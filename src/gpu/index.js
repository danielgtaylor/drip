import { compileDetail, watchDetail } from './detail.js'
import { programs } from './device.js'
import { createPage, fits } from './page.js'
import { syncFilm } from './sync.js'
import { snapshot } from './film.js'
import { accelerate } from './replay.js'
import { canDab } from './pen.js'
import { oilBrushes, warmOil } from './oil.js'

// A single sheet owns the accelerator. While simulating, the CPU copy is
// a checkpoint. A moving oil brush can also own a bounded set of tiles
// until the next readback. All other oil edits use CPU contact.
// Pass reconnect only while another device may still be tried. It is called
// once the painting is whole on the CPU after a real device loss.
export function controller(studio, ps, refresh, reconnect) {
  let page,
    detail,
    mirror = false,
    flush,
    tail,
    disabled = false,
    closed = false,
    inflight = 0
  let track = false,
    synced = false,
    lit
  const d = ps.d
  const brushes = oilBrushes(ps)
  const oilEdits = new Set()
  let moving
  let recovering
  warmOil(ps)
  async function drainOil(lift = false) {
    try {
      await moving.finish(lift)
      moving = undefined
    } catch (error) {
      // Finish the reconstructed CPU stroke even when mapAsync rejects
      // during the final lift.
      await fallback(error)
    }
  }
  const current = () => page?.layer === studio.current.layer
  // The page marks itself dirty when a contact lands. A move too short to
  // add a dab leaves the picture as it was.
  function invalidate(addsWater) {
    page.serial++
    if (addsWater) page.wet = true
    synced = false
  }
  function drop() {
    if (!page) return
    track = false
    oilEdits.clear()
    const layer = page.layer
    page.close()
    page = flush = lit = undefined
    for (const k of layer.tiles.keys()) layer.invalidate(k)
    refresh()
  }
  async function fallback(error) {
    if (disabled || closed) return
    disabled = true
    ps.listeners.delete(lost)
    d.removeEventListener('uncapturederror', lost)
    console.warn('Drip switched to the CPU', error)
    const oilStroke = !!moving
    moving?.stop()
    moving = undefined
    brushes.close()
    // A moving oil tool always starts from a synchronized CPU checkpoint.
    // That also covers a wash evolving under the tool. Rebuild just that
    // stroke and keep it open for subsequent pointer samples.
    const needsReplay = !oilStroke && page && !mirror && (!synced || !!studio.activeStroke)
    drop()
    if (oilStroke) studio.restartOil()
    // Input waits in the queue from here on, so no sample is lost.
    let retry = !!reconnect && await wasLost(d, error)
    if (needsReplay) {
      // GPU memory is inaccessible after a device loss. The portable log
      // includes the pressure samples and every completed simulation tick.
      await studio.recoverWash(fraction => {
        const percent = Math.min(99, Math.floor(fraction * 100))
        if (recovering === percent || closed) return
        recovering = percent
        refresh()
      }, retry ? async (...args) => {
        try {
          return await accelerate(...args)
        } catch (e) {
          // The next device failed too. Restore replays on the CPU instead.
          retry = false
          throw e
        }
      } : undefined)
    } else studio.releaseFilms()
    if (closed) return needsReplay
    studio.live = undefined
    refresh()
    if (retry) reconnect()
    return needsReplay
  }
  const lost = (e) => {
    if (!closed) run(() => fallback(e.error ?? e))
  }
  d.addEventListener('uncapturederror', lost)
  ps.listeners.add(lost)
  // Only transitions wait. Pointer samples in the common case go straight
  // to the brush, with the same spacing irrespective of host frame rate.
  function run(op) {
    if (closed) return
    let result
    try {
      result = tail
        ? tail.then(() => {
            if (!closed) return op()
          })
        : op()
    } catch (error) {
      result = fallback(error)
    }
    if (!result?.then) return
    const work = (tail = result.catch(fallback).finally(() => {
      if (tail === work) {
        tail = undefined
        if (!closed && !moving) refresh()
      }
    }))
    return work
  }
  let timeout
  function cool() {
    clearTimeout(timeout)
    // Avoid reading a large undo state back while a new stroke or its
    // first lighting pass is being submitted. Keep the nearest pair hot.
    timeout = setTimeout(() => {
      if (closed || disabled) return
      if (tail || studio.activeStroke) {
        cool()
        return
      }
      for (const stack of [studio.history, studio.future]) {
        for (const cp of stack.slice(0, -2)) {
          if (cp.film?.resident) {
            cp.film.cool().then(cool, lost)
            return
          }
        }
      }
    }, 120)
  }
  function render() {
    if (!page) return
    const l = page.layer
    // The first moving dab uploads any CPU edits. From then until the
    // brush drains, readbacks invalidate shadows even on neighbouring
    // tiles whose CPU copy is still blank. Uploading them erases live oil.
    let edits = mirror && !moving?.rolling && l.changed.size ? page.upload(l.changed) : undefined
    if (oilEdits.size) {
      for (const key of edits ?? []) oilEdits.add(key)
      // This covers all oil height changes, even when the wash moves
      // beyond the brush. The page tracks those colour changes separately.
      edits = [...oilEdits]
      oilEdits.clear()
    }
    if (lit !== studio.light || page.dirty) {
      page.present(studio.light, edits)
      lit = studio.light
    }
    l.changed.clear()
    l.direct.clear()
  }
  async function sealStroke() {
    const cp = studio.history.at(-1)
    if (!page || mirror || !cp?.film?.seal || cp.film.layer !== page.layer) return
    const patch = await cp.film.seal(page)
    if (patch) studio.replaceFilm(cp, patch)
  }
  // A resumed clock extends the last stroke. Re-establish the starting
  // state before allowing more ticks to modify its far end.
  async function resume(cp) {
    const patch = cp.film
    if (!page || mirror) open(patch.layer, false)
    await patch.flip(page)
    const full = await snapshot(page)
    await patch.flip(page)
    studio.replaceFilm(cp, full)
  }
  async function sync(release = false) {
    if (!page) return
    const resumeOnCPU = moving?.mixed && !mirror
    if (moving) await drainOil()
    if (!page) return
    if (!mirror && !synced) {
      flush?.()
      await syncFilm(page, track)
      if (closed) return
      track = false
      synced = true
    }
    if (resumeOnCPU) {
      // A mid-stroke read or a set ridge hands the rest of the stroke to
      // the CPU. Publish the last GPU paint before uploading new edits.
      render()
      mirror = true
    }
    if (release) {
      if (!studio.activeStroke) await sealStroke()
      // A canvas swap must not expose a half-rendered CPU sheet.
      render()
      const s = studio.sheets.find((s) => s.layer === page.layer)
      if (s) {
        page.present(studio.light)
        const ctx = s.canvas.getContext('2d')
        ctx.save()
        ctx.globalCompositeOperation = 'copy'
        ctx.drawImage(page.surface, 0, 0)
        ctx.restore()
      }
      if (studio.activeStroke) studio.activeStroke.contact = undefined
      const l = page.layer
      drop()
      l.changed.clear()
      l.direct.clear()
    }
  }
  // Eyedropper reads one Stored cell. The oil colour/finish already live
  // on the CPU after lift, even while fluid above them is GPU-owned.
  async function material(p) {
    if (moving) await sync()
    if (!page || mirror || synced) return studio.material(p)
    const { layer, state } = page
    const x = Math.floor(p.x), y = Math.floor(p.y)
    if (x < 0 || y < 0 || x >= layer.width || y >= layer.height) return
    const pixel = (layer.key(x, y) + 1) * 4096 + (y & 63) * 64 + (x & 63)
    const target = d.createBuffer({ size: 24, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    try {
      const enc = d.createCommandEncoder()
      enc.copyBufferToBuffer(state, pixel * 24, target, 0, 24)
      d.queue.submit([enc.finish()])
      await target.mapAsync(GPUMapMode.READ)
      const raw = target.getMappedRange()
      const a = new Float32Array(raw)
      const data = new Float32Array([a[0], a[1], ...new Float16Array(raw, 8, 4), a[4], a[5]])
      return studio.material(p, { layer, data })
    } finally {
      target.destroy()
    }
  }
  function eligible(layer) {
    return (
      !disabled &&
      fits(ps, layer) &&
      !studio.sheets.some((s) => s.layer !== layer && s.layer.active.size)
    )
  }
  function open(layer, cpu) {
    if (!page) {
      detail?.handoff(layer)
      page = createPage(ps, layer, studio.paper)
      if (studio.wetMap) page.showWater(true)
      synced = true
      refresh()
    } else if (mirror) {
      render()
      page.reload()
    }
    mirror = cpu
  }
  async function act(cmd, touch, stamp) {
    // A command before the pen lifts completes the mark first, with the
    // same final contact and pigment readback as lifting the pen.
    if (studio.activeStroke) await finish()
    else if (moving) await drainOil()
    if (closed) return
    studio.resolveFlow()
    const l = studio.current.layer
    if (page && !current()) await sync(true)
    else if (track) await sync()
    const stroke = cmd.kind === 'stroke',
      b = cmd.brush
    const dry = cmd.kind === 'dry' && current() && ![...l.tiles.values()].some(t => t.oil)
    const wash = dry || canDab(cmd, l)
    if (wash && eligible(l)) {
      const count = studio.log.length
      try {
        await sealStroke()
        open(l, false)
        const cp = await snapshot(page)
        if (closed) {
          cp.dispose()
          return
        }
        studio.act(cmd, touch, cp, stamp)
        if (dry) {
          page.dry()
          synced = false
        } else flush = page.brush.stroke(studio.activeStroke)
        const entry = studio.log.at(-1)
        entry.gpu = true
        if (!canDab(cmd, l, false)) entry.gpuBrush = true
        if (!touch) cool() // Touch may still become a pinch.
        return
      } catch (e) {
        const rebuilt = await fallback(e)
        if (closed) return
        // The command can already be in the log. Never apply it twice: a
        // rebuilt studio replayed it, otherwise finish it on the CPU.
        if (studio.log.length > count) {
          if (rebuilt) return
          if (cmd.kind === 'dry') studio.apply(studio.log.at(-1))
          else if (studio.activeStroke) studio.activeStroke.contact = undefined
          return
        }
      }
    }
    const wantsOil = stroke && (b.medium === 'oil' || cmd.tool === 'smudge') && eligible(l)
    // Dried washes remain material. Preserve their buried pigment even
    // when there are no more wet cells to run through the clock.
    const mixed = wantsOil && !!brushes.canMix(cmd) && !!(
      l.active.size || page?.wet || (page && !mirror) ||
      [...l.tiles.values()].some(t => t.stain || t.intercoat || t.traps || !t.oil)
    )
    const oil = wantsOil && (mixed || (!l.active.size && !page?.wet))
    // A CPU brush can edit the same display page, including a knife
    // crossing a moving wash. Keep its lighting and unchanged tiles.
    const reuse = page && stroke && eligible(l)
    if (reuse && !mirror) {
      await sealStroke()
      await sync()
      render()
    } else if (page && !reuse) await sync(true)
    if (closed) return
    if ((oil || reuse) && !disabled) {
      try {
        open(l, true)
      } catch (e) {
        await fallback(e)
      }
    }
    studio.act(cmd, touch, undefined, stamp)
    if (oil && page && !disabled)
      moving = brushes.begin(page, studio.activeStroke, oilEdits, mixed ? beginWake : undefined)
  }
  function beginWake() {
    page.reload()
    mirror = synced = false
    track = true
    studio.log.at(-1).gpu = true
  }
  function draw(p, stamp) {
    // Water can keep advancing on the CPU under a stationary press. A
    // moving GPU brush must start from a committed tick, never a preview.
    if (moving?.mixed && mirror) studio.resolveFlow()
    if (moving && !moving.supports(p)) return sync().then(() => studio.draw(p, stamp))
    studio.draw(p, stamp)
    if (moving) return moving.flush()
    if (flush) {
      flush()
      invalidate(flush.addsWater)
    }
  }
  async function finish() {
    if (moving) await drainOil(true)
    // Lifting can add a final short pull or a lone chisel impression.
    studio.finish()
    if (flush) {
      flush()
      if (flush.residue) studio.residue = await flush.residue()
      invalidate(flush.addsWater)
      flush = undefined
    }
    cool()
  }
  async function move(direction, options) {
    const cancel = direction === 'cancelTouch'
    // Undo or Redo before the pen lifts first completes the mark, so Undo
    // takes back all of it. A second finger still cancels the touch.
    if (!cancel && studio.activeStroke) await finish()
    if (closed) return
    if (moving) {
      if (cancel) {
        moving.stop()
        moving = undefined
        drop()
      } else await drainOil()
    }
    const cp = (direction === 'redo' ? studio.future : studio.history).at(-1)
    if (!cp) return
    if (cp.replay) {
      const redo = direction === 'redo'
      // Rebuilding works in a separate Studio. Cancelling it should leave
      // both the displayed page and the GPU controller intact.
      let restored
      try {
        restored = await studio.rebuildEdit(redo, { accelerate, ...options })
      } catch (error) {
        if (options?.signal?.aborted) return
        throw error
      }
      if (closed || options?.signal?.aborted) return
      drop()
      studio.finishReplay(redo, restored)
      return
    }
    if (!cancel && direction === 'undo') await sealStroke()
    const film = cp.film
    if (film?.partial) {
      if (page && page.layer !== film.layer) await sync(true)
      open(film.layer, false)
      await film.flip(page)
      synced = false
      flush = undefined
      studio[direction](film)
    } else if (page && !mirror && film?.resident && film.layer === page.layer) {
      const inverse = cancel ? undefined : await snapshot(page)
      film.restore(page)
      synced = false
      flush = undefined
      studio[direction](inverse)
    } else if (!film && page && cp.entry.command.kind === 'stroke' && cp.changes.has(page.layer) &&
               // Every sheet has an entry, mostly empty, in a multi-layer document.
               [...cp.changes].every(([layer, tiles]) => layer === page.layer || !tiles.size)) {
      // Restoring CPU oil tiles only invalidates the area hit by the brush.
      // Keep untouched tiles and the surface resident between Undo and Redo.
      await sync()
      render()
      studio[direction]()
      mirror = true
      render()
      page.reload()
      synced = true
    } else {
      if (page) await sync(true)
      if (film) await film.unpack(cp)
      studio[direction]()
    }
    cool()
  }
  function advance(deadline) {
    if (tail || inflight >= 3) return false
    const cp = studio.history.at(-1)
    if (!studio.future.length && cp?.film?.partial) {
      run(() => resume(cp))
      return false
    }
    if (!page || mirror) {
      const entry = studio.log.at(-1)
      const l = studio.current.layer
      // Resume GPU flow after a CPU brush. Simultaneously wet sheets
      // still share one CPU transport step.
      const afterContact =
        !cp?.fromLog && cp?.entry === entry && entry?.command.kind === 'stroke' && !canDab(entry.command, l)
      if (
        !entry ||
        (!entry.gpu && !afterContact) ||
        studio.activeStroke ||
        !l.active.size ||
        studio.future.length ||
        !eligible(l)
      )
        return studio.advance(deadline)
      try {
        studio.resolveFlow()
        open(l, false)
        entry.gpu = true
      } catch (e) {
        lost(e)
        return false
      }
    }
    if (!page.wet || studio.future.length || !studio.log.length) return false
    try {
      const force = studio.downhill
      page.step(force, studio.water)
      if (!cp?.film) track = true
      synced = false
      studio.recordFlow(studio.water, force.x, force.y)
      const wait = page.tick % 8 === 0 ? page.checkWet() : d.queue.onSubmittedWorkDone()
      inflight++
      wait.catch(lost).finally(() => {
        inflight--
      })
      return true
    } catch (e) {
      lost(e)
      return false
    }
  }
  return {
    get recovering() {
      return recovering
    },
    get overlay() {
      return current() ? page.overlay : undefined
    },
    get dirty() {
      return !!page && (page.dirty || lit !== studio.light)
    },
    get blocked() {
      return !!tail || inflight >= 3
    },
    get unsynced() {
      return !!moving || (!!page && !mirror && !synced)
    },
    isWet: (l) => (page && !mirror && page.layer === l ? page.wet : undefined),
    clock: (l) => (page && !mirror && page.layer === l ? page.tick : undefined),
    display(s, refresh = false) {
      if (!page || page.layer !== s.layer) return
      // Thumbnails and snapshots read the canvas on every panel render.
      // Relight only after a change; otherwise show the same texture again.
      if (refresh && (page.dirty || lit !== studio.light)) {
        page.present(studio.light)
        lit = studio.light
      } else if (refresh) page.show()
      return page.surface
    },
    zoom(art, canvas) {
      detail?.close()
      const view = watchDetail(studio, ps, () => page, art, canvas)
      detail = view
      return {
        request: view.request,
        close() {
          if (detail === view) detail = undefined
          view.close()
        },
      }
    },
    render,
    advance,
    act: (cmd, touch, stamp = performance.now()) => run(() => act(cmd, touch, stamp)),
    draw: (p, stamp = performance.now()) => run(() => draw(p, stamp)),
    finish: () => run(finish),
    // A rinsed brush must stay clean even if the previous lift is still reading pigment back.
    rinse: () => run(() => studio.rinse()),
    undo: options => run(() => move('undo', options)),
    redo: options => run(() => move('redo', options)),
    cancelTouch: () => run(() => move('cancelTouch')),
    // Project files consist of the event log. Drain queued input without
    // synchronizing any pigment or undo buffers.
    ready: () => tail ?? Promise.resolve(),
    material: p => run(() => material(p)),
    printPage: layer => page?.layer === layer ? page : undefined,
    sync: (release) => run(() => sync(release)) ?? Promise.resolve(),
    showWater: (value) =>
      run(() => {
        studio.showWater(value)
        page?.showWater(value)
        refresh()
      }),
    close() {
      closed = true
      clearTimeout(timeout)
      ps.listeners.delete(lost)
      d.removeEventListener('uncapturederror', lost)
      detail?.close()
      // The next painting shares this device and takes any validation
      // error as a lost device. Let work in flight finish with its buffers.
      const release = () => {
        moving?.stop()
        brushes.close()
        page?.close()
        for (const cp of [...studio.history, ...studio.future]) cp.film?.dispose()
      }
      if (tail) tail.then(release, release)
      else release()
    },
  }
}

const pause = (ms, value) => new Promise(resolve => setTimeout(resolve, ms, value))
// A failed readback can be reported just before the loss that caused it.
// A validation or memory error leaves the device alive, so don't retry it.
function wasLost(d, error) {
  if (globalThis.GPUError && error instanceof GPUError) return false
  return Promise.race([d.lost.then(() => true), pause(300, false)])
}

export function attach(studio, refresh) {
  let cancelled = false,
    warmup,
    live,
    retries = 2
  async function connect() {
    const previous = live
    const ps = await programs()
    if (cancelled || !ps) return
    let gone = false
    ps.d.lost.then(() => { gone = true })
    // A stroke continued on the CPU keeps its input until it lifts. Work
    // queued on the old controller and a CPU Undo replay finish first too.
    while (previous && !cancelled && (previous.blocked || studio.activeStroke || studio.replaying)) await pause(50)
    if (cancelled) return
    if (gone && previous) {
      retry()
      return
    }
    if (!fits(ps, studio.current.layer)) return
    previous?.close()
    live = controller(studio, ps, refresh, retries ? retry : undefined)
    studio.live = live
    refresh()
    // Compile print and viewport shaders after the first interactive
    // frame. Neither opening a project nor starting a stroke waits.
    warmup = setTimeout(() => compileDetail(ps).catch(() => {}), 350)
  }
  const start = () =>
    connect().catch((e) => console.warn('WebGPU unavailable. Using the CPU engine.', e))
  // A device that keeps failing must not rebuild the painting forever.
  function retry() {
    if (cancelled || !retries) return
    retries--
    start()
  }
  start()
  return () => {
    cancelled = true
    clearTimeout(warmup)
    live?.close()
    studio.live = undefined
  }
}
// Compile while the starter image or saved tile cache is loading. Input
// remains available through the SIMD engine if this takes a few frames.
export function warm() {
  programs().catch(() => {})
}
