import { commandDelay, flowDelay, flowWater, pointDelay } from '../studio.ts'
import { programs } from './device.js'
import { createPage, fits } from './page.js'
import { canDab } from './pen.js'
import { syncFilm } from './sync.js'

const sample = (e) => e.length === 4 || e.length === 6
// Preserve the runoff paths in older projects. A long level passage also
// benefits from GPU diffusion, even if the brush itself was a CPU brush.
const level = (e) => !sample(e) && e[0] >= 32 && !e[1] && !e[2]

export async function accelerate(studio, project, { extra, entries, clock }, { progress, signal, keepUndo = 0, states, stops }, total, movie) {
  const last = project.log[project.log.length - entries.length - 1]
  const lastGPU = entries.findLastIndex((e) => e.gpu || e.events.some(level))
  if (lastGPU < 0 && !(extra.length && (last?.gpu || extra.some(level)))) return false
  const ps = await programs().catch((err) => {
    // A movie can still use the CPU timeline if shader setup fails.
    if (!movie) throw err
    console.warn('GPU unavailable for timelapse', err)
  })
  signal?.throwIfAborted()
  if (!ps || !fits(ps, studio.current.layer)) return false
  const keepFrom = entries.length - keepUndo
  // The stain left on the brush is read back only for the first Undo step
  // and for the states saved on the way.
  const start = project.log.length - entries.length
  const stains = new Set([keepFrom, ...Array.from(stops?.values() ?? [], (edits) => edits - start)].map((end) =>
    entries.findLast((e, i) => i < end && e.command.kind === 'stroke' && e.command.tool === 'paint')))
  const { d } = ps
  let p,
    mirror,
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
  async function commit(close = true) {
    p.brush.submit()
    await syncFilm(p, !!studio.history.length)
    if (close) {
      p.close()
      p = undefined
    }
    check()
  }
  const eligible = (l) => fits(ps, l) && !studio.sheets.some((s) => s.layer !== l && s.layer.active.size)
  function open(layer) {
    if (mirror?.layer === layer) {
      p = mirror
      mirror = undefined
      // Upload checks tile revisions. Reload restores the clock and runs
      // just as creating a fresh page after a CPU stroke would.
      p.upload(layer.changed)
      p.reload()
    } else {
      mirror?.close()
      mirror = undefined
      p = createPage(ps, layer, studio.paper)
    }
    // Carry on from a saved page, unless something else came in between.
    if (clock?.layer === layer) {
      p.tick = clock.tick
      // The page named its wet tiles for the step it was opened with.
      p.wake()
    }
    clock = undefined
  }
  async function flow(e, gpu) {
    const [n, x, y] = e
    if (!n) return
    const water = flowWater(e)
    if (!p && (gpu || level(e)) && studio.wet && !studio.activeStroke) {
      const l = studio.sheets.find((s) => s.layer.active.size)?.layer
      if (l && eligible(l)) open(l)
    }
    if (p && !gpu && (x || y)) await commit()
    if (p) {
      flush?.()
      p.brush.submit()
      for (let i = 0; i < n; i += 8) {
        const count = Math.min(8, n - i)
        if (!p.wet) {
          // Dry steps change no paint, but the live clock counted them.
          // The next wash depends on the tick it starts from.
          p.tick += n - i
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
      // The saved page would have counted these steps too, had it been dry.
      if (clock && !studio.wet) clock = { ...clock, tick: clock.tick + n }
      else clock = undefined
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
    for (const [index, entry] of entries.entries()) {
      check()
      const l = studio.sheets.find((s) => s.id === entry.layer)?.layer
      // The live session judged this entry after committing the other
      // sheet, whose water may have dried on the GPU since it was opened.
      if (p && p.layer !== l) await commit()
      const dry = entry.gpuBrush && entry.command.kind === 'dry' && l && ![...l.tiles.values()].some(t => t.oil)
      const gpu = l && entry.gpu && (dry || canDab(entry.command, l, !!entry.gpuBrush)) && eligible(l)
      if (!gpu) clock = undefined
      if (p && !gpu) {
        await commit(false)
        mirror = p
        p = undefined
      }
      // Keep at most one page across strokes on the same sheet. Movies
      // consume the changed set when they composite a CPU frame.
      if (mirror && (movie || index > lastGPU || mirror.layer !== l ||
          entry.command.kind !== 'stroke' || !eligible(l))) {
        mirror.close()
        mirror = undefined
      }
      if (index >= keepFrom) {
        // Read the boundary without resetting the page's full tick count.
        // Diagonal flow depends on more than the saved four-phase cycle.
        if (p) await commit(false)
        studio.remember(entry)
      }
      if (gpu && dry) studio.selection = entry.layer
      else studio.apply(entry)
      if (gpu) {
        if (!p) open(l)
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
            if (flush?.residue && (stains.has(entry) || index >= keepFrom) && !movie)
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
      const edits = stops?.get(done)
      if (edits) {
        if (p) await commit(false)
        const log = project.log.slice(0, edits)
        await states.save(studio, { ...project, log }, p && { layer: p.layer, tick: p.tick }).catch(() => {})
        check()
      }
      const pause = tick(commandDelay)
      if (pause) await pause
    }
    check()
    if (movie) present()
    else if (p) await commit()
    return true
  } finally {
    mirror?.close()
    p?.close()
    d.removeEventListener('uncapturederror', fail)
  }
}
