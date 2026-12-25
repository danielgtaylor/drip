import { bind, dispatch, gatherProgram, guideProgram, indirect, listBytes, proofProgram } from './device.js'
import { createPage } from './page.js'
import { paperPixels } from '../materials.ts'
import { preparePaper } from '../printPaper.ts'
import { showCrop, changed, exposed, tileWindow, visibleCrop } from '../viewport.ts'
import display from './detail.wgsl?raw'

const compiled = new WeakMap()
export function compileDetail({ d, format }) {
  if (!compiled.has(d)) {
    const module = d.createShaderModule({ code: display })
    const draw = (entryPoint, blend) =>
      d.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint, targets: [{ format, blend }] },
      })
    compiled.set(
      d,
      Promise.all([
        proofProgram(d),
        guideProgram(d),
        gatherProgram(d),
        draw('paperLayer'),
        draw('paintLayer', {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        }),
      ]),
    )
  }
  return compiled.get(d)
}

function contains(a, b) {
  return a && a.left <= b.left && a.top <= b.top && a.right >= b.right && a.bottom >= b.bottom
}

// The active sheet shares the live paint buffers, including uncommitted
// water. Other sheets keep a bounded, read-only window of uploaded tiles.
function layerCache(ps, layer, resources) {
  const { d } = ps
  const { fine, guide, linear, camera, code } = resources
  // Two strips exposed by a pan, one area of contacts or edits, and the crop.
  const commands = Array.from({ length: 4 }, () => uniform(d))
  const [proof, [axes], [gather], , paint] = code
  const { STORAGE, UNIFORM, INDIRECT, COPY_DST } = GPUBufferUsage
  const list = d.createBuffer({ size: listBytes, usage: STORAGE | UNIFORM | INDIRECT | COPY_DST })
  let copy, tiles, last, source, frame, image, show
  const view = uniform(d)
  function release() {
    copy?.close()
    tiles = copy = undefined
  }
  function prepare(enc, live, light, crop, bounds, opacity) {
    const { x, y, w, h, scale } = crop
    if (live) release()
    else {
      if (!contains(tiles, bounds)) {
        release()
        tiles = tileWindow(layer.cols, Math.ceil(layer.height / 64), crop, 104)
        copy = createPage(ps, layer, resources.paper, true, tiles.keys)
        copy.present(light)
      } else {
        const edits = copy.upload(tiles.keys)
        if (edits || copy.light !== light) copy.present(light, edits)
      }
      copy.light = light
    }
    const page = live ?? copy
    if (image?.width !== w || image.height !== h) {
      image?.destroy()
      image = storage(d, w, h)
      show = bind(d, paint, { 0: view, 1: image })
      last = undefined
    }
    // Redraw what the page changed since this view's last frame. Moving water
    // is only known on the GPU, so list and draw its tiles there.
    const { whole, area, first, last: end } = page.changes(source === page ? frame : undefined)
    if (whole) last = undefined
    const regions = exposed(last, x, y, w, h)
    if (last && area) regions.push(...changed(crop, area))
    const flowed = last && first
    if (regions.length || flowed) {
      // A stroke can grow or replace the oil and intercoat buffers. Resolve
      // the bindings after upload, even if the display size didn't change.
      const buffers = page.printBindings()
      const directions = { 0: buffers[0], 1: page.state, 4: buffers[4], 5: page.traps, 6: guide, 15: list }
      const surface = { ...buffers, 9: image, 12: fine, 13: guide, 15: list }
      const pass = enc.beginComputePass()
      // Region uniforms are per layer. Queue writes precede submission
      // of this entire frame, including other sheets with different pans.
      function command(i, area, first = 0, end = 0) {
        d.queue.writeBuffer(commands[i], 0, new Uint32Array([...area, scale, 1, first, end]))
        return { 11: commands[i] }
      }
      for (const [i, area] of regions.entries()) {
        const region = command(i, area)
        const cells = area.map((n) => Math.ceil((n / scale + 3) / 8))
        dispatch(pass, axes, bind(d, axes, { ...directions, ...region }), cells[0], cells[1])
        const group = bind(d, proof, { ...surface, ...region }, { 14: linear })
        dispatch(pass, proof, group, Math.ceil(area[0] / 8), Math.ceil(area[1] / 8))
      }
      if (flowed) {
        const region = command(3, [w, h, x, y], first, end)
        d.queue.writeBuffer(list, 0, new Uint32Array([10, 10, 0, 0, 10 * scale, 10 * scale, 0, 0]))
        dispatch(pass, gather, bind(d, gather, { 0: buffers[0], 9: page.flowTiles, 10: list, ...region }),
          Math.ceil(page.count / 64))
        indirect(pass, axes, bind(d, axes, { ...directions, ...region }), list, 0)
        indirect(pass, proof, bind(d, proof, { ...surface, ...region }, { 14: linear }), list, 16)
      }
      pass.end()
    }
    last = crop
    frame = page.frame
    source = page
    d.queue.writeBuffer(view, 0, camera(crop, opacity / 100))
    return show
  }
  function close() {
    release()
    image?.destroy()
    view.destroy()
    for (const b of [...commands, list]) b.destroy()
  }
  return { prepare, release, close }
}

function uniform(d) {
  return d.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
}
function storage(d, w, h) {
  return d.createTexture({
    size: [w, h],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  })
}

export function detailRenderer(ps, code, studio, ctx, surface) {
  const { d } = ps
  const { width, height } = studio.spec
  const { paper } = studio
  const [, , , base, paint] = code
  function pixels(size, data, channels = 4) {
    const texture = d.createTexture({
      size: [size, size],
      format: channels === 4 ? 'rgba8unorm' : 'r8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    })
    d.queue.writeTexture({ texture }, data, { bytesPerRow: size * channels }, [size, size])
    return texture
  }
  const linear = d.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
  })
  const fine = pixels(surface.size, surface.pixels)
  const fibre = pixels(
    surface.size,
    Uint8Array.from(surface.light, (v) => v + 128),
    1,
  )
  const tile = pixels(512, paperPixels(paper))
  const guide = storage(d, width, height)
  const view = uniform(d)
  const sheet = bind(d, base, { 0: view, 2: tile, 3: fibre }, { 4: linear })
  const layers = new Map()
  function camera({ x, y, scale }, opacity) {
    const u = new Uint32Array([x, y, scale, 0, width, height])
    new Float32Array(u.buffer)[3] = opacity
    return u
  }
  const resources = { code, fine, guide, linear, paper, camera }
  function draw(crop, visible, live, bounds) {
    const enc = d.createCommandEncoder()
    for (const [layer, cache] of layers) {
      if (visible.some((s) => s.layer === layer)) continue
      cache.close()
      layers.delete(layer)
    }
    d.queue.writeBuffer(view, 0, camera(crop, 1))
    const groups = visible.map(({ layer, opacity }) => {
      if (!layers.has(layer)) layers.set(layer, layerCache(ps, layer, resources))
      return layers
        .get(layer)
        .prepare(enc, live?.layer === layer ? live : undefined, studio.light, crop, bounds, opacity)
    })
    const color = ctx.getCurrentTexture()
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: color.createView(), loadOp: 'clear', storeOp: 'store' }],
    })
    pass.setPipeline(base)
    pass.setBindGroup(0, sheet)
    pass.draw(3)
    if (groups.length) pass.setPipeline(paint)
    for (const group of groups) {
      pass.setBindGroup(0, group)
      pass.draw(3)
    }
    pass.end()
    d.queue.submit([enc.finish()])
  }
  function close() {
    for (const cache of layers.values()) cache.close()
    for (const b of [fine, fibre, tile, guide, view]) b.destroy()
  }
  return { draw, close, handoff: (layer) => layers.get(layer)?.release(), scale: surface.size / 256 }
}

// Keep the ordinary sheet under the detail view. While pipelines compile,
// on a small zoom or when memory is tight it remains directly interactive.
export function watchDetail(studio, ps, active, art, target) {
  const { width, height } = studio.spec
  const cols = Math.ceil(width / 64),
    rows = Math.ceil(height / 64)
  const touch = matchMedia('(pointer: coarse)').matches
  const surfaces = new Map()
  let raf = 0,
    closed = false,
    waiting = false,
    pending = false
  let ctx, scene, code, paper, preparing
  function release() {
    target.hidden = true
    delete target.dataset.scale
    scene?.close()
    scene = undefined
    if (ctx) {
      ctx.unconfigure()
      target.width = target.height = 1
      ctx = undefined
    }
  }
  function close() {
    closed = true
    cancelAnimationFrame(raf)
    surfaces.clear()
    observer.disconnect()
    document.removeEventListener('visibilitychange', request)
    release()
  }
  function failed(e) {
    if (closed) return
    console.warn('High resolution zoom unavailable', e)
    close()
  }
  function request() {
    if (closed || raf) return
    if (waiting) pending = true
    else raf = requestAnimationFrame(frame)
  }
  function ready() {
    waiting = false
    if (pending) {
      pending = false
      request()
    }
  }
  function frame() {
    raf = 0
    try {
      update()
    } catch (e) {
      failed(e)
    }
  }
  function update() {
    const bounds = art.getBoundingClientRect()
    const screen = art.closest('.surface').getBoundingClientRect()
    const live = active()
    const visible = studio.sheets.filter(
      (s) => s.visible && s.opacity && (s.layer === live?.layer || s.layer.tiles.size),
    )
    const limit = (touch ? 4.2e6 : 8.4e6) / Math.max(1, visible.length / 2)
    const crop = visibleCrop(width, height, bounds, screen, devicePixelRatio, limit)
    if (!crop || studio.wetMap || document.hidden) {
      release()
      return
    }
    const { x, y, w, h, scale } = crop
    if (paper !== studio.paper) {
      release()
      surfaces.clear()
      preparing = undefined
      paper = studio.paper
    }
    const id = paper
    if (!surfaces.has(scale)) {
      if (preparing !== scale) {
        preparing = scale
        preparePaper(id, scale, () => !closed && paper === id && preparing === scale).then((result) => {
          if (!result || closed) return
          surfaces.set(scale, result)
          preparing = undefined
          request()
        }, failed)
      }
      // Never leave an old painting covering more recent brush strokes.
      target.hidden = true
      return
    }
    if (!code || (live && !live.frame)) return

    const region = tileWindow(cols, rows, crop)
    // Include the staging copy, oil finish and buried pigment in the
    // estimate. The active GPU layer needs no duplicate paint buffers.
    let bytes = w * h * 4 * (1 + visible.length) + width * height * 4 + 6e6
    const { keys } = tileWindow(cols, rows, crop, 104)
    for (const { layer } of visible) {
      if (layer === live?.layer) continue
      let count = 0,
        hidden = false
      for (const k of keys) {
        const tile = layer.tiles.get(k)
        if (tile?.oil) count++
        if (tile?.stain || tile?.intercoat) hidden = true
      }
      const oils = count ? Math.min(keys.length, Math.max(8, 2 ** Math.ceil(Math.log2(count)))) : 0
      bytes += 8e6 + ((keys.length + 1) * (count ? 33 : 29) + oils * (hidden ? 40 : 16)) * 4096
    }
    if (bytes > (touch ? 150 : 256) * 1024 * 1024 || Math.max(w, h) > ps.d.limits.maxTextureDimension2D) {
      release()
      return
    }
    if (!ctx) {
      ctx = target.getContext('webgpu')
      if (!ctx) throw Error('Missing WebGPU canvas')
      ctx.configure({ device: ps.d, format: ps.format, alphaMode: 'opaque' })
    }
    if (target.width !== w || target.height !== h) {
      target.width = w
      target.height = h
    }
    if (scene?.scale !== scale) {
      scene?.close()
      scene = detailRenderer(ps, code, studio, ctx, surfaces.get(scale))
    }
    scene.draw(crop, visible, live, region)
    showCrop(target, crop, width, height)
    // Coalesce input if a slower GPU is still working on the last view.
    waiting = true
    ps.d.queue.onSubmittedWorkDone().then(ready, failed)
  }
  const observer = new ResizeObserver(request)
  document.addEventListener('visibilitychange', request)
  observer.observe(art)
  observer.observe(art.closest('.surface'))
  compileDetail(ps).then((result) => {
    code = result
    request()
  }, failed)
  request()
  return { request, close, handoff: (layer) => scene?.handoff(layer) }
}
