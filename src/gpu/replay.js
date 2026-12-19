import { commandDelay, flowDelay, flowWater, pointDelay } from '../studio.ts'
import { programs } from './device.js'
import { createPage, fits } from './page.js'
import { canDab } from './pen.js'
import { syncFilm } from './sync.js'

const sample = (e) => e.length === 4 || e.length === 6
// Preserve the runoff paths in older projects. A long level passage also
// benefits from GPU diffusion, even if the brush itself was a CPU brush.
const level = (e) => !sample(e) && e[0] >= 32 && !e[1] && !e[2]

export async function accelerate(studio, project, { extra, entries }, { progress, signal }, total, movie) {
  const last = project.log[project.log.length - entries.length - 1]
  if (
    !entries.some((e) => e.gpu || e.events.some(level)) &&
    !(extra.length && (last?.gpu || extra.some(level)))
  )
    return false
  const ps = await programs().catch((err) => {
    // A movie can still use the CPU timeline if shader setup fails.
    if (!movie) throw err
    console.warn('GPU unavailable for timelapse', err)
  })
  signal?.throwIfAborted()
  if (!ps || !fits(ps, studio.current.layer)) return false
  const lastPaint = entries.findLast((e) => e.command.kind === 'stroke' && e.command.tool === 'paint')
  const { d } = ps
  let p,
    flush,
    done = 0,
    strokes = 0,
    since = performance.now(),
    error
  const fail = (e) => {
    error = e.error
  }
  d.addEventListener('uncapturederror', fail)
  function check() {
    signal?.throwIfAborted()
    if (error) throw error
  }
  async function yieldFrame() {
    progress?.(done / total)
    await new Promise((resolve) => setTimeout(resolve, 0))
    check()
    since = performance.now()
  }
  // The same replay can supply a movie frame directly from the wet
  // surface. Only read paint back when a CPU tool actually needs it.
  function present() {
    flush?.()
    p?.brush.submit()
    p?.present(studio.light)
    studio.composite(movie.canvas, p, true)
  }
  function tick(delay, budget = 16) {
    if (movie) return movie.advance(delay, done, strokes, present)
    if (performance.now() - since >= budget) return yieldFrame()
  }
  async function commit() {
    p.brush.submit()
    await syncFilm(p)
    p.close()
    p = undefined
    check()
  }
  const eligible = (l) => fits(ps, l) && !studio.sheets.some((s) => s.layer !== l && s.layer.active.size)
  async function flow(e, gpu) {
    const [n, x, y] = e
    if (!n) return
    const water = flowWater(e)
    if (!p && (gpu || level(e)) && studio.wet && !studio.activeStroke) {
      const l = studio.sheets.find((s) => s.layer.active.size)?.layer
      if (l && eligible(l)) p = createPage(ps, l, studio.paper)
    }
    if (p && !gpu && (x || y)) await commit()
    if (p) {
      flush?.()
      p.brush.submit()
      for (let i = 0; i < n; i += 8) {
        const count = Math.min(8, n - i)
        if (!p.wet) {
          done += n - i
          break
        }
        for (let k = 0; k < count; k++) p.step({ x, y }, water)
        done += count
        if (count === 8) await p.checkWet()
        check()
        const pause = tick(count * flowDelay, 32)
        if (pause) await pause
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (!studio.wet) {
          done += n - i
          break
        }
        for (const s of studio.sheets) s.layer.step(studio.paper, { x, y }, water)
        done++
        const pause = tick(flowDelay)
        if (pause) await pause
      }
    }
  }
  try {
    for (const e of extra) await flow(e, last?.gpu)
    for (const entry of entries) {
      check()
      const l = studio.sheets.find((s) => s.id === entry.layer)?.layer
      // The live session judged this entry after committing the other
      // sheet, whose water may have dried on the GPU since it was opened.
      if (p && p.layer !== l) await commit()
      const dry = entry.gpuBrush && entry.command.kind === 'dry' && l && ![...l.tiles.values()].some(t => t.oil)
      const gpu = l && entry.gpu && (dry || canDab(entry.command, l, !!entry.gpuBrush)) && eligible(l)
      if (p && (!gpu || p.layer !== l)) await commit()
      if (gpu && dry) studio.selection = entry.layer
      else studio.apply(entry)
      if (gpu) {
        p ??= createPage(ps, l, studio.paper)
        if (dry) {
          p.brush.submit()
          p.dry()
        } else flush = p.brush.stroke(studio.activeStroke, true)
      }
      if (entry.command.kind === 'stroke') strokes++
      let ms = 0
      let release = entry.events.length - 1
      while (release >= 0 && !sample(entry.events[release])) release--
      for (const [j, e] of entry.events.entries()) {
        if (sample(e)) {
          studio.consume(e)
          if (p && flush?.addsWater) p.wet = true
          // Wet pickup samples the state at the start of each live pen
          // packet. Keep the packet boundaries identical on replay.
          if (flush?.residue || entry.gpuBrush) flush?.()
          done++
          if (j === release) {
            studio.finish()
            flush?.()
            if (flush?.residue && entry === lastPaint && !movie)
              studio.residue = await flush.residue()
            flush = undefined
          }
          const pause = tick(pointDelay(e[3], ms))
          ms = e[3]
          if (pause) await pause
        } else await flow(e, entry.gpu)
      }
      studio.finish()
      flush?.()
      flush = undefined
      done++
      const pause = tick(commandDelay)
      if (pause) await pause
    }
    check()
    if (movie) present()
    else if (p) await commit()
    return true
  } finally {
    p?.close()
    d.removeEventListener('uncapturederror', fail)
  }
}
