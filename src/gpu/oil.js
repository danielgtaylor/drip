import { decodePaste, returnPaste, preserveFilm } from './transfer.js'
import { N, W, M, BOUND } from '../paint.ts'
import { SET } from '../oil.ts'
import {
  encode, pipelines, grainBuffer, pack, tileBytes, batch, stride, uniformSize, maxArea,
} from './oil-kernel.js'

const compiled = new WeakMap()
export function warmOil({ d }) {
  if (compiled.has(d)) return compiled.get(d).ready
  // Oil is optional. A shader rejected by a driver must not take down
  // already working watercolor and lighting pipelines on the device.
  const state = {}
  compiled.set(d, state)
  function compile(key, mixed) {
    d.pushErrorScope('validation')
    const compiling = pipelines(d, mixed)
    return Promise.all([compiling, d.popErrorScope()]).then(
      ([program, error]) => {
        if (error) console.warn('Using CPU oil brushes', error)
        else state[key] = program
      },
      error => console.warn('Using CPU oil brushes', error),
    )
  }
  state.ready = Promise.all([compile('program', false), compile('wake', true)])
  return state.ready
}

// A regular oil page can contain isolated dry ridges or washes. Check just
// the tiles this move could touch, before consuming any of its samples.
const safe = new WeakMap()
function mobileOnly(t, mixed) {
  if (!t) return true
  if (t.wind || (!mixed && (t.damp || t.stain || t.intercoat))) return false
  if (mixed && !t.body && !t.ground) return true
  const was = safe.get(t)
  if (was?.revision === t.revision && was.mixed === mixed) return was.ok
  let ok = true
  for (let q = 0; q < N; q++) {
    const i = 8 * q
    if ((!mixed && (t.data[i + W] || t.data[i + M] || t.data[i + BOUND])) ||
        (t.body?.[q] & SET) || (t.ground?.[q * 6 + 5] & SET)) {
      ok = false
      break
    }
  }
  safe.set(t, { revision: t.revision, mixed, ok })
  return ok
}
function supports(s, point, mixed) {
  const p = s.last
  if (!p) return true
  const x = Math.round(point.x * 100) / 100, y = Math.round(point.y * 100) / 100
  // A squeeze after motion can reach new tiles along the brush edges.
  // Even a move shorter than one spacing interval orients the bristles.
  if (x === p.x && y === p.y && (!s.lastContact || s.tool === 'smudge' ||
      Math.round(point.pressure * 1000) / 1000 <= s.peak + .015)) return true
  const l = s.layer, r = Math.ceil(s.brush.size * (s.tool === 'smudge' ? .8 : .65)) + 4
  const a = s.lastContact ?? p
  const left = Math.max(0, Math.min(a.x, p.x, x) - r) >> 6
  const top = Math.max(0, Math.min(a.y, p.y, y) - r) >> 6
  const right = Math.min(l.width, Math.max(a.x, p.x, x) + r)
  const bottom = Math.min(l.height, Math.max(a.y, p.y, y) + r)
  for (let row = top; row * 64 < bottom; row++)
    for (let col = left; col * 64 < right; col++)
      if (!mobileOnly(l.tiles.get(row * l.cols + col), mixed)) return false
  return true
}

// The CPU tile remains the pre-edit tile until it leaves the brush. Use
// the ordinary first-write checkpoint when returning it, including on
// revisits. A miss in the rectangular bounds shouldn't allocate a tile.
function unpack(page, stroke, keys, buffer, mixed) {
  const f = new Float32Array(buffer), bytes = new Uint8Array(buffer)
  const l = stroke.layer
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    preserveFilm(l.tiles.get(k))
    const flags = decodePaste(bytes, i * tileBytes)
    if (!(flags & 1)) continue
    const t = l.touch(k)
    t.raised = true
    t.oil ??= new Float32Array(N * 4)
    t.body ??= new Uint16Array(N)
    returnPaste(t, flags, stroke.original, k)
    if (mixed) {
      // Buried pigment is a material reservoir, not the half-precision
      // display tint. Return it with the exact oil tile it belongs to.
      const at = keys.length * N * 12 + i * N * 10
      const stain = f.subarray(at, at + N * 5), inter = f.subarray(at + N * 5, at + N * 10)
      const nonempty = a => {
        for (let j = 0; j < a.length; j += 5) if (a[j]) return a.slice()
      }
      t.stain = nonempty(stain)
      t.intercoat = nonempty(inter)
    }
    l.markShadows(k)
    safe.set(t, { revision: t.revision, mixed, ok: true })
    page.oilReturned(k, t)
  }
}

const tableOffset = (2564 + 512 * 4) * 4
const tipBytes = 512 * 16
const capacity = 84 // fits even a 9 x 9 footprint at maximum diameter
const stagingTiles = 12
const minBrush = 96, minSmudge = 120

// Allocate on the first moving contact and reuse across strokes. All
// mutable buffers belong to one controller, never to a global device.
function allocate(d, s, mixed) {
  const { STORAGE, UNIFORM, COPY_SRC, COPY_DST } = GPUBufferUsage
  const owned = []
  function buffer(label, size, usage = STORAGE | COPY_DST) {
    const b = d.createBuffer({ label, size, usage })
    owned.push(b)
    return b
  }
  try {
    const grain = grainBuffer(d, s.paper)
    owned.push(grain)
    const slots = new Uint32Array(s.layer.cols * Math.ceil(s.layer.height / 64))
    const tool = buffer('oil bristles', tableOffset + slots.byteLength)
    const meta = buffer('oil contacts', batch * stride, UNIFORM | COPY_DST)
    const image = buffer('oil working tiles', capacity * tileBytes, STORAGE | COPY_SRC | COPY_DST)
    const live = buffer('oil pickup', tipBytes + 224 * 32 + 512 * 4, STORAGE | COPY_SRC | COPY_DST)
    const receipts = buffer('oil samples', (1 + maxArea * (mixed ? 2 : 1)) * 32)
    const layers = mixed && buffer('buried wash', capacity * N * 40, STORAGE | COPY_SRC | COPY_DST)
    const heads = mixed && buffer('wake links', (slots.length + 1) * N * 4, STORAGE | COPY_DST | COPY_SRC)
    const staging = new Float32Array(stagingTiles * tileBytes / 4)
    return {
      paper: s.paper, slots, tool, meta, image, live, staging, layers, heads, mixed, receipts, grain,
      buffers: [meta, image, grain, tool, live, receipts],
      close: () => owned.forEach(b => b.destroy()),
    }
  } catch (error) {
    owned.forEach(b => b.destroy())
    throw error
  }
}

export function oilBrushes(ps) {
  const { d } = ps
  let pool, idle
  function close() {
    clearTimeout(idle)
    pool?.close()
    pool = undefined
  }
  function canMix(cmd) {
    const b = cmd.brush, state = compiled.get(d)
    if (cmd.tool === 'smudge') return state?.program && state.wake && canSmudge(b) && b.size >= minSmudge && b.size <= 350
    return state?.program && state.wake && cmd.tool === 'paint' && b.contactVersion === 3 &&
      b.size >= minBrush && b.size <= 350 && b.load && !b.limited && b.smear &&
      (b.shape === 'round' || b.shape === 'flat') && b.bristles !== undefined &&
      b.texture !== undefined && b.pickup !== undefined && b.stiffness !== undefined && (b.drag ?? b.pickup) > 0
  }
  function canSmudge(b) {
    return !b.scrape && b.target !== 'wash' && b.smear && b.smear !== 'ripple' &&
      (b.shape !== 'fan' || b.size <= 320)
  }
  function begin(page, s, edits, onMix) {
    const b = s.brush, program = compiled.get(d)?.program
    const mixed = !!onMix
    if (!program || b.size < (s.tool === 'smudge' ? minSmudge : minBrush) || b.size > 350) return
    if (s.tool === 'smudge') {
      if (!canSmudge(b)) return
    } else if (s.tool !== 'paint' || !s.localPickup || !s.traction || !s.tip ||
        !s.original || !s.bare || b.limited || !b.load || b.texture === undefined ||
        (b.shape !== 'round' && b.shape !== 'flat')) return
    const l = s.layer
    let current, payload = new ArrayBuffer(batch * stride)
    const dabs = []
    // Stroke.to may interpolate an entire canvas in a single call.
    // Defer submission, but keep all contacts and their original order.
    s.movingOil = (p, prior) => {
      if (dabs.length * stride === payload.byteLength) {
        const bigger = new ArrayBuffer(payload.byteLength * 2)
        new Uint8Array(bigger).set(new Uint8Array(payload))
        payload = bigger
      }
      const dab = encode(payload, dabs.length * stride, s, p, undefined, prior)
      if (dab && mixed) {
        const u = new Uint32Array(payload, dabs.length * stride, stride / 4)
        u.set([l.width, l.height], 60)
        u[67] = 1
      }
      if (dab) dabs.push(dab)
    }
    function flush() {
      if (!dabs.length) return
      if (!current) {
        clearTimeout(idle)
        if (pool && (pool.mixed !== mixed || pool.paper !== s.paper ||
            pool.slots.length !== l.cols * Math.ceil(l.height / 64))) close()
        pool ??= allocate(d, s, mixed)
        // A flat tip may have just laid its first contact on the CPU.
        for (const key of page.upload(l.changed) ?? []) edits.add(key)
        onMix?.()
        current = rolling(page, program, pool, s, edits)
        s.singleColor = false
        s.bare?.clear()
      }
      return current.submit(dabs, payload)
    }
    function stop() {
      s.movingOil = undefined
      if (current) {
        current.stop()
        idle = setTimeout(close, 5000)
      }
    }
    return {
      mixed,
      get rolling() { return !!current },
      supports: p => supports(s, p, mixed),
      flush,
      stop,
      async finish(lift) {
        if (lift && s.tool === 'smudge' && s.lastContact) {
          s.movingOil(s.last)
          await flush()
        }
        if (current) await current.drain()
        stop()
      },
    }
  }
  return { begin, close, canMix }
}

function rolling(page, program, pool, s, edits) {
  const { d } = page.ps, { slots, tool, meta, image, live, staging } = pool
  const l = s.layer, { stages } = program
  const free = Array.from({ length: capacity }, (_, i) => capacity - 1 - i)
  const resident = new Set()
  const bristles = new Float32Array(tableOffset / 4)
  bristles.set(s.hairs)
  bristles.set(s.profile, 512)
  if (s.tip) bristles.set(s.tip, 1537)
  // A split load stops four guard hairs short of the end of the tip.
  const fresh = [...s.ink, s.metal]
  for (let i = 0; i < 512; i++) bristles.set(fresh, 2564 + 4 * i)
  if (s.bands) bristles.set(s.bands, 2564)
  d.queue.writeBuffer(tool, 0, bristles)
  d.queue.writeBuffer(live, 0, s.tufts)

  const wake = pool.mixed && compiled.get(d).wake
  const pull = wake && s.tool === 'smudge' && s.brush.target !== 'oil' ? page.brush.washPulls(s) : null
  let group, finish, waterGroup, hidden
  function draw(keys, dabs, payload, start, end) {
    const upload = [...keys].filter(k => !resident.has(k)).sort((a, b) => a - b)
    for (const k of upload) {
      slots[k] = free.pop()
      resident.add(k)
    }
    if (upload.length) d.queue.writeBuffer(tool, tableOffset, slots)
    for (let i = 0; i < upload.length;) {
      let j = i + 1
      while (j < upload.length && j - i < stagingTiles && upload[j] === upload[i] + j - i &&
             slots[upload[j]] === slots[upload[i]] + j - i) j++
      pack(l, upload[i], j - i, s.original, staging)
      d.queue.writeBuffer(image, slots[upload[i]] * tileBytes, staging.buffer, 0, (j - i) * tileBytes)
      if (wake) {
        staging.fill(0, 0, (j - i) * N * 10)
        for (let k = i; k < j; k++) {
          const t = l.tiles.get(upload[k])
          if (t?.stain) staging.set(t.stain, (k - i) * N * 10)
          if (t?.intercoat) staging.set(t.intercoat, (k - i) * N * 10 + N * 5)
        }
        d.queue.writeBuffer(pool.layers, slots[upload[i]] * N * 40, staging.buffer, 0, (j - i) * N * 40)
      }
      i = j
    }
    page.oilWrite(keys, pool.mixed)
    for (const k of keys) edits.add(k)
    // Reserving newly touched slots can replace the sparse lighting buffer.
    const bindings = page.printBindings()
    if (wake && hidden !== bindings[10]) {
      hidden = bindings[10]
      const buffers = [meta, pool.grain, pool.receipts, page.state, page.damp, pool.layers, hidden, pool.heads]
      waterGroup = d.createBindGroup({
        layout: wake.layout,
        entries: wake.bindings.map((binding, i) => ({
          binding, resource: binding ? { buffer: buffers[i] } : { buffer: meta, size: uniformSize },
        })),
      })
    }
    if (finish !== bindings[5]) {
      finish = bindings[5]
      const buffers = [...pool.buffers, bindings[1], finish, bindings[4]]
      group = d.createBindGroup({
        layout: program.layout,
        entries: buffers.map((buffer, binding) => ({
          binding, resource: binding ? { buffer } : { buffer, size: uniformSize },
        })),
      })
    }
    d.queue.writeBuffer(meta, 0, payload, start * stride, (end - start) * stride)
    if (pull) {
      for (let i = start; i < end; i++) pull.prepare(i-start, ...dabs[i].pull)
      pull.upload(end-start)
    }
    const encoder = d.createCommandEncoder()
    const pass = encoder.beginComputePass()
    for (let i = start; i < end; i++) {
      const { lanes, bounds: [x, y, x1, y1] } = dabs[i]
      pass.setBindGroup(0, group, [(i - start) * stride])
      pass.setPipeline(stages[0])
      pass.dispatchWorkgroups(Math.max(4, lanes + 2))
      pass.setPipeline(stages[1])
      pass.dispatchWorkgroups(Math.ceil((x1 - x) / 16), Math.ceil((y1 - y) / 8))
      if (s.tool === 'paint') {
        pass.setPipeline(stages[2])
        pass.dispatchWorkgroups(8)
      }
      if (wake) {
        pass.setBindGroup(0, waterGroup, [(i - start) * stride])
        for (const stage of wake.stages) {
          pass.setPipeline(stage)
          pass.dispatchWorkgroups(Math.ceil((x1 - x) / 16), Math.ceil((y1 - y) / 8))
        }
      }
      // A stroke targeting both media pulls the wash immediately after
      // each drag uncovers the lower coat, before the next dab can dig in.
      pull?.draw(pass, i-start)
    }
    pass.end()
    d.queue.submit([encoder.finish()])
  }

  // Start returning tiles behind the brush before its next contact
  // needs the space. They keep their slots until unpacked. A reversal
  // into them, a full cache or a handoff must wait for that one copy.
  let pending, fault, stopped = false
  function retire(keys) {
    const done = read(keys).catch(error => { fault = error }).finally(() => { pending = undefined })
    pending = { keys: new Set(keys), done }
  }
  async function read(keys, tip = false) {
    keys.sort((a, b) => slots[a] - slots[b])
    const size = keys.length * (tileBytes + (wake ? N * 40 : 0))
    // The sentinel tile in the wake list has one flag per sheet tile.
    // Include it with the returning tip, with no extra wait at pen-up.
    const flags = tip && wake && page.modified ? slots.byteLength : 0
    const dest = d.createBuffer({
      label: 'return oil', size: size + (tip ? tipBytes : 0) + flags,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    })
    try {
      const enc = d.createCommandEncoder()
      for (let i = 0; i < keys.length;) {
        let j = i + 1
        while (j < keys.length && slots[keys[j]] === slots[keys[i]] + j - i) j++
        enc.copyBufferToBuffer(image, slots[keys[i]] * tileBytes, dest, i * tileBytes, (j - i) * tileBytes)
        if (wake) enc.copyBufferToBuffer(pool.layers, slots[keys[i]] * N * 40, dest,
          keys.length * tileBytes + i * N * 40, (j - i) * N * 40)
        i = j
      }
      if (tip) enc.copyBufferToBuffer(live, 0, dest, size, tipBytes)
      if (tip && wake) {
        if (flags) enc.copyBufferToBuffer(pool.heads, 0, dest, size + tipBytes, flags)
        enc.clearBuffer(pool.heads, 0, slots.byteLength)
      }
      d.queue.submit([enc.finish()])
      await dest.mapAsync(GPUMapMode.READ)
      if (stopped) return // cancelled touch, closed document or device loss
      const buffer = dest.getMappedRange()
      unpack(page, s, keys, buffer, pool.mixed)
      if (tip) s.tufts.set(new Float32Array(buffer, size, 2048))
      if (flags && page.modified) {
        const landed = new Uint32Array(buffer, size + tipBytes, slots.length)
        for (let k = 0; k < landed.length; k++) if (landed[k]) page.modified.add(k)
      }
      for (let j = keys.length - 1; j >= 0; j--) {
        resident.delete(keys[j])
        free.push(slots[keys[j]])
      }
    } finally {
      dest.destroy()
    }
  }
  function outside(bounds) {
    const [left, top, right, bottom] = bounds
    return [...resident].filter(k => {
      const x = (k % l.cols) * 64, y = Math.floor(k / l.cols) * 64
      return x >= right || y >= bottom || x + 64 <= left || y + 64 <= top
    })
  }
  // Split a fast jump at contact boundaries. Never thin the samples to
  // make them fit. Small packets can share a transfer on the next move.
  function submit(dabs, payload, start = 0) {
    if (fault) throw fault
    let end = start, remaining = free.length
    const keys = new Set()
    while (end < dabs.length && end - start < batch) {
      const [x0, y0, x1, y1] = dabs[end].bounds
      const extra = []
      let need = 0
      for (let y = y0 & ~63; y < y1; y += 64) {
        for (let x = x0 & ~63; x < x1; x += 64) {
          const k = l.key(x, y)
          if (keys.has(k)) continue
          if (pending?.keys.has(k)) return pending.done.then(() => submit(dabs, payload, start))
          extra.push(k)
          if (!resident.has(k)) need++
        }
      }
      if (need > remaining) break
      for (const k of extra) keys.add(k)
      remaining -= need
      end++
    }
    if (end === start) {
      if (pending) return pending.done.then(() => submit(dabs, payload, start))
      const leaving = outside(dabs[start].bounds)
      if (!leaving.length) throw Error('Oil footprint exceeds the working set')
      return read(leaving).then(() => submit(dabs, payload, start))
    }
    draw(keys, dabs, payload, start, end)
    if (end < dabs.length) {
      if (pending) return pending.done.then(() => submit(dabs, payload, end))
      const leaving = outside(dabs[end - 1].bounds)
      if (leaving.length) return read(leaving).then(() => submit(dabs, payload, end))
      return submit(dabs, payload, end)
    }
    // Leave room for a fast move while the oldest tiles return. Cap
    // each background transfer at ~5 MiB of oil plus any buried wash.
    if (!pending && free.length < 40) {
      const leaving = outside(dabs[end - 1].bounds)
      if (leaving.length >= 18) retire(leaving.slice(0, 28))
    }
    dabs.length = 0
  }
  return {
    submit,
    stop() { stopped = true },
    async drain() {
      if (pending) await pending.done
      if (fault) throw fault
      await read([...resident], true)
    },
  }
}
