import { airField } from './air.js'
import { incline, runBytes } from './incline.js'
import { packRuns, read } from './film.js'
import { bind, dispatch, indirect, params, textureData, rigData, taps } from './device.js'
import { pen } from './pen.js'
import { papers, defaultWater } from '../materials.ts'
import { showIntercoat, showThrough } from '../oil.ts'
import { N, dispersion } from '../paint.ts'

const stride = 24
const union = (a, b) => a
  ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]
  : b
export const tileCount = (l) => l.cols * Math.ceil(l.height / 64)
export function fits(ps, l) {
  const n = tileCount(l) + 1
  return (
    n * N * stride <= ps.d.limits.maxStorageBufferBindingSize &&
    l.runs.length <= 192 &&
    l.runs.every((r) => !r.path && (r.channel?.length ?? 0) <= 1024)
  )
}

// Shaders only read the paper. Share one copy of each surface per device
// across pages, zoom windows and replays instead of rebuilding it for each,
// so closing a page leaves it in place.
const surfaces = new WeakMap()
function paperBuffer(d, id) {
  let byId = surfaces.get(d)
  if (!byId) surfaces.set(d, (byId = new Map()))
  if (!byId.has(id)) {
    const data = textureData(id)
    const { STORAGE, COPY_DST, COPY_SRC } = GPUBufferUsage
    const b = d.createBuffer({ label: 'paper', size: data.byteLength, usage: STORAGE | COPY_DST | COPY_SRC })
    d.queue.writeBuffer(b, 0, data)
    byId.set(id, b)
  }
  return byId.get(id)
}

// Keep stable addresses across the whole sheet. A bead can cross a tile
// during a dispatch without waiting for the host to map a new neighbour.
// Only one layer owns these buffers. Oil colour and buried coats are sparse.
// For zooming a CPU-backed layer, pack just the visible tiles and a
// guard band for shadow rays. Keep all shader coordinates in sheet space.
export function createPage(ps, l, id, printing = false, keys) {
  const { d } = ps
  const { STORAGE, COPY_DST, COPY_SRC, UNIFORM } = GPUBufferUsage
  const owned = []
  function alloc(label, size, usage = STORAGE | COPY_DST | COPY_SRC, data) {
    if (usage & STORAGE && size > d.limits.maxStorageBufferBindingSize) throw Error(label + ' too large')
    const b = d.createBuffer({ label, size, usage })
    owned.push(b)
    if (data) d.queue.writeBuffer(b, 0, data)
    return b
  }
  const init = (label, data, uniform = false) =>
    alloc(label, data.byteLength, uniform ? UNIFORM | COPY_DST : undefined, data)

  const count = tileCount(l),
    slots = keys?.length ?? count,
    n = (slots + 1) * N,
    w = l.width,
    h = l.height
  const table = new Uint32Array(3 * count + 1)
  for (let i = 0; i < slots; i++) {
    const key = keys ? keys[i] : i
    table[i] = key
    table[count + key] = i + 1
  }
  const cfg = alloc('flow parameters', 64, UNIFORM | COPY_DST)
  const state = alloc('paint', n * stride),
    damp = alloc('damp', n * 4),
    traps = alloc('granules', n)
  const halo = alloc('line endpoints', printing ? stride * 128 : (count + 1) * 128 * stride)
  const paper = paperBuffer(d, id),
    tiles = init('tile tables', table)
  const base = { 0: cfg, 1: state, 2: damp, 3: paper, 4: tiles }
  // Which step last moved water in each tile, then calls from wake().
  const flowTiles = alloc('flow tiles', (2 * count + 1) * 4)
  // The tiles to run next. Its fixed size in common.wgsl has room for more
  // tiles than fit in the largest paint buffer.
  const wetTiles = alloc('wet tiles', 16384, STORAGE | UNIFORM | COPY_DST | COPY_SRC | GPUBufferUsage.INDIRECT)
  const calls = new Uint32Array(count)
  let called = false
  const transport = { ...base, 9: flowTiles }
  const capture = bind(d, ps.capture, { 0: cfg, 1: state, 2: damp, 4: tiles, 6: halo, 9: flowTiles })
  const gather = bind(d, ps.gather, { 0: cfg, 9: flowTiles, 12: wetTiles })
  const air = airField(d, ps, l, alloc, { ...base, 13: wetTiles }, traps, halo)
  const ordered = bind(d, ps.ordered, transport)
  const list = alloc('drips', runBytes)
  const flag = alloc('wet', 4)
  const check = bind(d, ps.wet, { 0: cfg, 1: state, 2: damp, 7: flag, 9: flowTiles })
  const settings = alloc('lighting', 64, UNIFORM | COPY_DST),
    rays = alloc('shadow rays', 48 * 32, UNIFORM | COPY_DST)
  const rig = alloc('reflections', (2 * 65536 + 8192) * 4)
  const texture = d.createTexture({
    size: printing ? [1, 1] : [w, h],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  // Only oil casts shadows. A watercolor never needs the full mask.
  let mask = alloc('no shadows', 4), shadow
  const blit = bind(d, ps.present, { 0: texture })
  const surface = document.createElement('canvas')
  surface.width = printing ? 1 : w
  surface.height = printing ? 1 : h
  const context = printing ? null : surface.getContext('webgpu')
  if (!printing && !context) throw Error('Missing WebGPU canvas')
  context?.configure({ device: d, format: ps.format, alphaMode: 'premultiplied' })
  function mark(left, top, right, bottom) {
    // Includes smudges that pull wash outside the oil footprint.
    p.dirty = true
    touched = union(touched, [left, top, right, bottom])
    const reached = []
    for (let y = top & ~63; y < bottom; y += 64)
      for (let x = left & ~63; x < right; x += 64) reached.push(l.key(x, y))
    wake(reached)
    if (p.modified) for (const k of reached) p.modified.add(k)
  }
  // The flow passes follow water from tile to tile by themselves. Name every
  // tile whose water changes in any other way. If it was added, it will not
  // move otherwise. If it was removed, the line endpoints still hold it, and
  // paint would flow out of them into the next wash beside that tile.
  function wake(keys) {
    const step = (p.tick & 0xffffff) + 1
    if (keys) for (const k of keys) calls[k] = step
    else calls.fill(step)
    called = true
  }
  function sendCalls() {
    if (called) d.queue.writeBuffer(flowTiles, 4 * (count + 1), calls)
    called = false
  }
  // List the tiles with water that moved after one step, or that were woken
  // since another, and how many workgroups to run on each.
  function collect(pass, after, woken = 0xffffffff) {
    sendCalls()
    d.queue.writeBuffer(wetTiles, 0, new Uint32Array([1, 64, 0, 8, 8, 0, after, woken]))
    dispatch(pass, ps.gather, gather, 1)
  }
  const brush = printing ? null : pen(d, ps, l, { base, traps, mark, air }, id)
  // The zoomed view draws less often than the sheet. Collect what changed
  // since the frame it last drew: a rectangle of contacts and edits, and the
  // first and last water step. The tiles those steps moved carry their stamps.
  let change = {}, since = 0
  function changes(frame) {
    const result = frame === since ? change : { whole: true }
    change = {}
    since = p.frame
    return result
  }
  function clearFlow() {
    d.queue.writeBuffer(flowTiles, 0, new Uint32Array(count + 1))
    if (change.first) change.whole = true
  }
  const p = {
    ps,
    layer: l,
    state,
    damp,
    traps,
    list,
    count,
    texture,
    surface,
    brush,
    flowTiles,
    flowed: false,
    uploaded: new Set(),
    modified: new Set(),
    changes,
    clearFlow,
    serial: 0,
    frame: 0,
    wet: l.active.size > 0,
    dirty: true,
    tick: l.phase,
    step,
    air,
    dry() {
      const enc = d.createCommandEncoder()
      enc.clearBuffer(list, 0, 16)
      air.reset(enc)
      const pass = enc.beginComputePass()
      dispatch(pass, ps.dryPaper, bind(d, ps.dryPaper, { 1: state, 2: damp }), 32, count)
      pass.end()
      d.queue.submit([enc.finish()])
      p.replaceWash(false)
    },
    // Drying and film restoration replace the wash across the sheet.
    replaceWash(wet) {
      p.modified = null
      p.wet = wet
      p.serial++
      d.queue.writeBuffer(flowTiles, 0, new Uint32Array(count + 1))
      wake()
      change.whole = shadeAll = p.dirty = true
    },
    present,
    // Draw the finished texture to the canvas again, without relighting.
    show() {
      if (!printing) display(d.createCommandEncoder())
    },
    showWater,
    checkWet,
    close,
    upload,
    wake,
    oilWrite(keys, mixed) {
      // Displaced water can land outside the tiles under the brush.
      if (mixed) wake()
      if (mixed && p.wet) change.whole = shadeAll = true
      if (mixed && p.modified) for (const k of keys) p.modified.add(k)
      reserveOil(keys, true, mixed)
      trace = p.dirty = true
    },
    // GPU writes already updated the lighting surface. A subsequent
    // CPU edit will bump the revision again and upload as usual.
    oilReturned(key, tile) {
      seen.set(key, { tile, revision: tile.revision })
    },
    reload,
    printBindings: () => ({ ...base, 0: settings, 5: oils, 6: rig, 7: mask, 10: buried }),
  }
  let flow,
    shading,
    light,
    reflect,
    shadeAll = false,
    moved = false, // water steps since the last frame
    shown = 0,
    area = 0, // what the lighting uniforms cover: sheet, contact or wet tiles
    trace = true,
    touched // wash contacts since the last frame: left, top, right, bottom
  const oilSlots = new Map()
  let oils = alloc('oil finish', 16),
    buried = alloc('retained pigment', 24)
  const batch = 12
  const data = new ArrayBuffer(batch * (6 + 14 * N) * 4)
  const head = new Uint32Array(data),
    floats = new Float32Array(data),
    bytes = new Uint8Array(data)
  let staging
  const setup = init('sheet size', params(l), true)
  const under = new Float16Array(N * 12)
  const seen = new Map()
  function reserveOil(ids, painting, mixed = false) {
    let hidden = mixed || buried.size > 24
    const was = oilSlots.size
    for (const k of ids) {
      const t = l.tiles.get(k)
      if (!painting && !t?.oil) continue
      if (!oilSlots.has(k)) {
        table[2 * count + table[count + k]] = oilSlots.size
        oilSlots.set(k, oilSlots.size)
      }
      if (t?.stain || t?.intercoat) hidden = true
    }
    if (was !== oilSlots.size) d.queue.writeBuffer(tiles, 0, table)
    function grow(b, bytes) {
      if (b.size >= oilSlots.size * N * bytes) return b
      const next = alloc(
        b.label,
        Math.min(slots, Math.max(8, 2 ** Math.ceil(Math.log2(oilSlots.size)))) * N * bytes,
      )
      const enc = d.createCommandEncoder()
      enc.copyBufferToBuffer(b, 0, next, 0, b.size)
      d.queue.submit([enc.finish()])
      b.destroy()
      shading = undefined
      wetGroup = undefined
      return next
    }
    if (oilSlots.size && !shadow) {
      mask = alloc('shadows', n * 4)
      shadow = bind(d, ps.trace, { 0: settings, 1: state, 4: tiles, 7: mask, 8: rays })
      shading = undefined
    }
    oils = grow(oils, 16)
    // Growth preserves all previous slots. Only the first retained wash
    // changes a lighting uniform. Keep a moving brush's redraw local.
    if (hidden && buried.size === 24) light = undefined
    if (hidden) buried = grow(buried, 24)
    if (!shading)
      shading = bind(d, ps.shade, { ...base, 0: settings, 5: oils, 6: rig, 7: mask, 9: texture, 10: buried, 13: wetTiles })
    return hidden
  }
  function upload(keys) {
    const ids = [...keys].filter((k) => {
      const t = l.tiles.get(k),
        prev = seen.get(k)
      // A GPU wake can reach previously blank paper without an upload.
      // Undoing it must explicitly clear even a slot we've never seen.
      // A read-only copy is written by uploads alone, so a slot that was
      // blank when last sent is still blank.
      if (prev && t === prev.tile && (t ? t.revision === prev.revision : printing)) return false
      seen.set(k, { tile: t, revision: t?.revision })
      return true
    })
    const hidden = reserveOil(ids, false)
    if (!ids.length) return
    // Even dry CPU pigments must round-trip through the packed GPU
    // representation on the next flow sync. Keep this across reloads.
    if (!printing) for (const key of ids) p.uploaded.add(key)
    staging ??= alloc('tile upload', data.byteLength, STORAGE | COPY_DST)
    const group = bind(d, ps.upload, { 0: setup, 1: state, 2: damp, 4: tiles, 5: staging, 6: oils, 7: traps })
    let cursor
    function put(a) {
      if (!a) return 0
      const start = cursor
      if (a instanceof Float32Array) floats.set(a, start)
      else bytes.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), start * 4)
      cursor += a.byteLength / 4
      return start
    }
    for (let base = 0; base < ids.length; base += batch) {
      const size = Math.min(batch, ids.length - base)
      cursor = 6 * size
      for (let j = 0; j < size; j++) {
        const k = ids[base + j],
          t = l.tiles.get(k)
        const oil = put(t?.oil)
        if (t?.ground && oil) for (let i = 0; i < N; i++) showThrough(t, i, floats, oil + 4 * i)
        head.set([table[count + k], put(t?.data), put(t?.damp), put(t?.traps), oil, put(t?.body)], j * 6)
        if (hidden && oil) {
          const inter = t.intercoat ? new Float32Array(N * 8) : undefined
          under.fill(0)
          if (t.stain || inter)
            for (let i = 0; i < N; i++) {
              if (t.stain) for (let j = 0; j < 4; j++) under[12 * i + j] = t.stain[i * 5 + j]
              if (inter) {
                showIntercoat(t, i, inter, 8 * i)
                for (let j = 0; j < 4; j++) under[i * 12 + 4 + j] = inter[i * 8 + 2 + j]
                under[12 * i + 8] = inter[i * 8 + 1]
              }
            }
          d.queue.writeBuffer(buried, oilSlots.get(k) * N * 24, under)
        }
      }
      d.queue.writeBuffer(staging, 0, data, 0, cursor * 4)
      const enc = d.createCommandEncoder()
      const pass = enc.beginComputePass()
      dispatch(pass, ps.upload, group, 32, size)
      pass.end()
      d.queue.submit([enc.finish()])
    }
    trace = true
    p.dirty = true
    return ids
  }
  let wetContext, wetGroup
  function showWater(on) {
    if (on === !!p.overlay) return
    if (!on) {
      wetContext.unconfigure()
      p.overlay.width = p.overlay.height = 0
      wetContext = wetGroup = p.overlay = undefined
      return
    }
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    wetContext = canvas.getContext('webgpu')
    wetContext.configure({ device: d, format: ps.format, alphaMode: 'premultiplied' })
    p.overlay = canvas
    p.dirty = true
  }
  upload(keys ?? l.tiles.keys())
  function reload() {
    air.reload()
    p.modified = new Set()
    p.tick = l.phase
    p.wet = l.active.size > 0
    p.serial++
    // Undo and CPU brushes can also have taken water away, on any tile.
    wake()
    // Steps are counted from here again.
    shadeAll ||= moved
    shown = p.tick
    if (l.runs.length) d.queue.writeBuffer(list, 0, packRuns(l.runs))
    else d.queue.writeBuffer(list, 0, new Uint32Array(4))
  }
  if (!printing) reload()
  function step(angle, water = defaultWater) {
    p.flowed = true
    const tick = p.tick++
    moved = p.dirty = true
    const { x, y } = angle,
      g = Math.hypot(x, y),
      drive = 0.15 / Math.max(1, Math.abs(x) + Math.abs(y))
    const { absorb, spread, tooth } = papers[id]
    const phase = tick & 3
    // A nonzero step stamp exactly representable in f32. Reusing
    // a stamp on wrap or undo can only include extra tiles.
    const stamp = (tick & 0xffffff) + 1
    change.first ??= stamp
    if (stamp < change.first) change.whole = true
    change.last = stamp
    const rate = dispersion(spread, g, phase) * (water.diffusion / 50)
    d.queue.writeBuffer(
      cfg,
      0,
      params(
        l,
        [x * drive, y * drive, absorb, spread * 0.118],
        [tooth, water.diffusion / 50, water.edge / 50, 2 ** ((water.drying - 50) / 25)],
        [phase, rate, stamp, g],
      ),
    )
    const enc = d.createCommandEncoder()
    if (g > 0.08 && !flow) flow = incline(d, ps.inclination, base, count, alloc, list, traps, flowTiles, wetTiles)
    enc.clearBuffer(list, 0, g > 0.08 && water.drips ? 4 : 8)
    // Only wet tiles measure their pools again. The rest must read as empty.
    if (g > 0.08) enc.clearBuffer(flow.pools)
    const pass = enc.beginComputePass()
    dispatch(pass, ps.capture, capture, 1, 1, count)
    collect(pass, tick & 0xffffff)
    air.advance(pass, count, wetTiles)
    if (rate > 0) {
      const lines = Math.ceil((phase & 1 ? w : h) / 32)
      dispatch(pass, ps.ordered, ordered, lines)
    }
    if (g > 0.08) flow.step(enc, pass, tick, x, y, g, absorb, water, count)
    else pass.end()

    d.queue.submit([enc.finish()])
  }
  async function checkWet() {
    const serial = p.serial
    sendCalls()
    const enc = d.createCommandEncoder()
    enc.clearBuffer(flag)
    const pass = enc.beginComputePass()
    dispatch(pass, ps.wet, check, count)
    pass.end()
    const [data] = await read(d, enc, [flag])
    if (serial === p.serial) p.wet = !!new Uint32Array(data)[0]
  }
  // The colour texture and occlusion mask persist between frames. Only
  // oil height casts shadows, with a maximum ray length of 32 px. Flow
  // and displaced water can change colour farther away in the same frame.
  const region = new Float32Array(4)
  // In WebKit a snapshot taken between draws can read the next drawable
  // in the swap chain, two frames behind the one just submitted. Once the
  // visible sheet goes idle, copy the finished texture to those drawables
  // too. This never advances water, records events or re-runs the lighting.
  const settle = !printing && navigator.vendor === 'Apple Computer, Inc.'
  let pause, frame, copies
  function settleFrame() {
    frame = 0
    if (p.dirty || !surface.isConnected) return
    display(d.createCommandEncoder())
    if (--copies) frame = requestAnimationFrame(settleFrame)
  }
  function scheduleCopies() {
    copies = 2
    frame = requestAnimationFrame(settleFrame)
  }
  function present(next, edits) {
    let x0 = 0, y0 = 0, nx = 8, ny = 8, nz = slots, rect = false
    // A wash contact on still water changes nothing beyond its own cells
    // and the slopes beside them. Any other pending change needs a full pass.
    const only = !shadeAll && !trace && !printing && !edits?.length && light === next
    const local = touched && !moved && only
    // Water that moved only relights its own tiles, and those of contacts.
    const flowing = moved && only
    if ((touched || moved) && !local && !flowing) shadeAll = true
    if (touched) change.area = union(change.area, touched)
    if (light !== next || (trace && !edits?.length)) change.whole = true
    if (local) {
      const [left, top, right, bottom] = touched
      x0 = Math.max(0, left - 8) & ~7
      y0 = Math.max(0, top - 8) & ~7
      nx = Math.ceil((Math.min(w, right + 8) - x0) / 8)
      ny = Math.ceil((Math.min(h, bottom + 8) - y0) / 8)
      nz = 1
      rect = true
    } else if (edits?.length) {
      let left = l.cols, right = 0, top = Math.ceil(h / 64), bottom = 0
      for (const key of edits) {
        const x = key % l.cols, y = Math.floor(key / l.cols)
        left = Math.min(left, x)
        top = Math.min(top, y)
        right = Math.max(right, x + 1)
        bottom = Math.max(bottom, y + 1)
      }
      left = Math.max(0, left * 64 - 32)
      top = Math.max(0, top * 64 - 32)
      right = Math.min(w, right * 64 + 32)
      bottom = Math.min(h, bottom * 64 + 32)
      change.area = union(change.area, [left, top, right, bottom])
      if (!printing && light === next) {
        x0 = left
        y0 = top
        nx = Math.ceil((right - left) / 8)
        ny = Math.ceil((bottom - top) / 8)
        nz = 1
        rect = true
      }
    }
    if (light !== next) {
      light = next
      const depth = (light.depth ?? 50) / 50,
        r = Math.hypot(light.x, light.y),
        s = r ? Math.sin((Math.min(1, r) * Math.PI) / 2) / r : 0
      const x = light.x * s,
        y = light.y * s,
        paths = taps(x, y, depth)
      region.set(paths.ends)
      region[3] = 0
      d.queue.writeBuffer(
        settings,
        0,
        params(
          l,
          [x, y, light.reflection / 100, light.shadow / 100],
          [depth, papers[id].depth, +(buried.size > 24)],
          region,
        ),
      )
      area = 0
      d.queue.writeBuffer(rays, 0, paths.buffer)
      if (!reflect || reflect.polish !== light.polish || reflect.environment !== light.environment) {
        d.queue.writeBuffer(rig, 0, rigData(light))
        reflect = light
      }
      trace = true
    } else if (region[0] !== x0 || region[3] !== y0) {
      region[0] = x0
      region[3] = y0
      d.queue.writeBuffer(settings, 48, region)
    }
    const covers = flowing ? 2 : +(rect && !shadeAll)
    if (area !== covers) d.queue.writeBuffer(settings, 44, new Float32Array([(area = covers)]))
    p.frame++
    const enc = d.createCommandEncoder()
    const draw = enc.beginComputePass()
    if (trace && oilSlots.size) dispatch(draw, ps.trace, shadow, nx, ny, nz)
    if (printing) {
      draw.end()
      d.queue.submit([enc.finish()])
      trace = p.dirty = false
      return
    }
    if (flowing) {
      collect(draw, shown, shown)
      indirect(draw, ps.shade, shading, wetTiles, 12)
    } else if (shadeAll) dispatch(draw, ps.shade, shading, 8, 8, slots)
    else dispatch(draw, ps.shade, shading, nx, ny, nz)
    draw.end()
    display(enc)
    shown = p.tick & 0xffffff
    trace = shadeAll = moved = p.dirty = false
    touched = undefined
    if (settle) {
      clearTimeout(pause)
      if (frame) cancelAnimationFrame(frame)
      pause = setTimeout(scheduleCopies, 160)
    }
  }
  function drawSurface(enc, target, pipeline, group) {
    const pass = enc.beginRenderPass({
      colorAttachments: [
        { view: target.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' },
      ],
    })
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, group)
    pass.draw(3)
    pass.end()
  }
  function display(enc) {
    drawSurface(enc, context, ps.present, blit)
    if (wetContext) {
      wetGroup ??= bind(d, ps.wetness, { 0: setup, 1: state, 2: damp, 4: tiles, 5: oils })
      drawSurface(enc, wetContext, ps.wetness, wetGroup)
    }
    d.queue.submit([enc.finish()])
  }
  function close() {
    clearTimeout(pause)
    if (frame) cancelAnimationFrame(frame)
    brush?.close()
    showWater(false)
    for (const b of owned) b.destroy()
    texture.destroy()
    context?.unconfigure()
    surface.width = surface.height = 0
  }
  return p
}
