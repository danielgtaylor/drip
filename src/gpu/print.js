import { programs, proofProgram, guideProgram, bind, dispatch, listBytes } from './device.js'
import { createPage, fits, tileCount } from './page.js'

// A band is only an output window. Sampling, shadow rays and normals have
// access to the full source, including both sides of every band boundary.
export async function printer(studio, sheets, scale, rows, stock) {
  const ps = await programs()
  if (!ps || !sheets.length) return
  const { d } = ps
  const width = studio.spec.width * scale
  if (width > d.limits.maxTextureDimension2D) return
  const [pipeline, [axes]] = await Promise.all([proofProgram(d), guideProgram(d)])
  const pitch = Math.ceil(width / 64) * 256
  const maps = new Map()
  const stage = d.createBuffer({
    size: pitch * rows,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  })
  // The shaders also bind a list of tiles, which only the zoomed view fills.
  const strip = d.createBuffer({ size: listBytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const output = d.createTexture({
    size: [width, rows],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })
  const relief = d.createTexture({
    size: [stock.size, stock.size],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  })
  d.queue.writeTexture({ texture: relief }, stock.pixels, { bytesPerRow: stock.size * 4 }, [
    stock.size,
    stock.size,
  ])
  const sample = d.createSampler({
    minFilter: 'linear',
    magFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
  })
  function close() {
    relief.destroy()
    for (const { page, guide, owned } of maps.values()) {
      guide.destroy()
      if (owned) page.close()
    }
    stage.destroy()
    strip.destroy()
    output.destroy()
  }
  try {
    // Limit temporary GPU storage. Sort by material coverage so a tiny
    // accent layer doesn't displace the main painting from the budget.
    let budget = 224 * 1024 * 1024
    const source = layer => studio.live?.printPage(layer)
    const ordered = sheets.slice().sort((a, b) =>
      +!!source(b.layer) - +!!source(a.layer) || b.layer.tiles.size - a.layer.tiles.size)
    for (const sheet of ordered) {
      const { layer } = sheet
      const active = source(layer)
      if (active && active.ps.d !== d) throw Error('GPU changed before printing')
      if (!active && (!fits(ps, layer) || !layer.tiles.size)) continue
      const count = tileCount(layer)
      const oil = [...layer.tiles.values()].filter((t) => t.oil)
      const depth = oil.some((t) => t.stain || t.intercoat) ? 40 : 16
      const bytes =
        (count + 1) * 4096 * (oil.length ? 33 : 29) +
        layer.width * layer.height * 4 +
        Math.min(count, oil.length ? Math.max(8, 2 ** Math.ceil(Math.log2(oil.length))) : 0) * 4096 * depth +
        5 * 1024 * 1024
      if (!active && bytes > budget) continue
      budget -= bytes
      const page = active ?? createPage(ps, layer, studio.paper, true)
      const guide = d.createTexture({
        size: [layer.width, layer.height],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      })
      maps.set(sheet, { page, guide, owned: !active })
      if (!active) page.present(studio.light)
      const bindings = page.printBindings()
      // Zoom and print derive their bristle directions from the same live
      // height field. The strip buffer is reused after this submission.
      d.queue.writeBuffer(strip, 0, new Uint32Array([width, layer.height * scale, 0, 0, scale, 0]))
      const enc = d.createCommandEncoder()
      const pass = enc.beginComputePass()
      dispatch(pass, axes, bind(d, axes, {
        0: bindings[0], 1: page.state, 4: bindings[4], 5: page.traps, 6: guide, 11: strip, 15: strip,
      }), Math.ceil(layer.width / 8), Math.ceil(layer.height / 8))
      pass.end()
      d.queue.submit([enc.finish()])
      maps.get(sheet).group = bind(
        d,
        pipeline,
        { ...page.printBindings(), 9: output, 11: strip, 12: relief, 13: guide, 15: strip },
        { 14: sample },
      )
    }
  } catch (e) {
    close()
    throw e
  }
  return {
    close,
    async render(sheet, y, height) {
      const data = maps.get(sheet)
      if (!data) return
      d.queue.writeBuffer(strip, 0, new Uint32Array([width, height, 0, y, scale, 0]))
      const enc = d.createCommandEncoder()
      const pass = enc.beginComputePass()
      dispatch(pass, pipeline, data.group, Math.ceil(width / 8), Math.ceil(height / 8))
      pass.end()
      enc.copyTextureToBuffer({ texture: output }, { buffer: stage, bytesPerRow: pitch }, [width, height])
      d.queue.submit([enc.finish()])
      await stage.mapAsync(GPUMapMode.READ)
      try {
        const bytes = new Uint8ClampedArray(stage.getMappedRange())
        const image = new ImageData(width, height)
        for (let i = 0; i < height; i++)
          image.data.set(bytes.subarray(i * pitch, i * pitch + width * 4), i * width * 4)
        return image
      } finally {
        stage.unmap()
      }
    },
  }
}
