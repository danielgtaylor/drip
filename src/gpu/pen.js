import { bind, dispatch, params } from './device.js'
import { fibers, papers, clamp, defaultBrush } from '../materials.ts'
import { liftTufts } from '../bristles.ts'
import { washBands } from '../wash-tip.ts'

const shapeId = { round: 0, wash: 1, flat: 2, filbert: 3, fan: 4, dry: 5, knife: 6, rigger: 7 }

// The same Stroke supplies the interpolated contacts, tangents, pressure
// curve and tuft seed on either backend.
export function pen(d, ps, l, fields, id) {
  const { base, traps } = fields
  const { STORAGE, COPY_DST, UNIFORM } = GPUBufferUsage
  const owned = []
  const alloc = (size, usage = STORAGE) => {
    const b = d.createBuffer({ size, usage: usage | COPY_DST })
    owned.push(b)
    return b
  }
  // Pen in dab.wgsl. Keep the per-dab pigment and coverage scratch on
  // the GPU, outside the small range uploaded with each pointer packet.
  const held = 16, tip = held + 16 * washBands
  const reservoir = tip + 16 * washBands + 64 * washBands * (16 + 4)
  const packet = alloc(reservoir + 16 + 64 * 96, STORAGE | GPUBufferUsage.COPY_SRC),
    hairs = alloc(2048),
    fibre = alloc(fibers.byteLength),
    cfg = alloc(64, UNIFORM)
  d.queue.writeBuffer(cfg, 0, params(l))
  d.queue.writeBuffer(fibre, 0, fibers)
  const contact = { 0: cfg, 1: base[1], 2: base[2], 3: base[3], 4: base[4], 6: packet }
  const pickup = bind(d, ps.pickup, { ...contact, 7: hairs, 8: fibre })
  const reload = bind(d, ps.reload, { 6: packet })
  const group = bind(d, ps.mark, {
    ...contact,
    5: traps,
    7: hairs,
    8: fibre,
  })
  const payload = new ArrayBuffer(packet.size - reservoir)
  const meta = new Int32Array(payload, 0, 4),
    values = new Float32Array(payload, 16)
  const tooth = papers[id].tooth
  // Replay knows many contacts ahead of time. Stage their data once and
  // interleave copies with the original ordered dispatches. In particular,
  // dirty pickup still observes exactly the same per-sample paint state.
  let pending, staging, upload, used = 0, contacts = 0
  function submit() {
    if (!pending) return
    d.queue.writeBuffer(staging, 0, upload, 0, used)
    d.queue.submit([pending.finish()])
    pending = undefined
    contacts = used = 0
  }
  function write(buffer, offset, data, size = data.byteLength) {
    if (!upload) {
      d.queue.writeBuffer(buffer, offset, data.buffer ?? data, data.byteOffset ?? 0, size)
      return
    }
    if (used + size > upload.length || contacts >= 96) submit()
    pending ??= d.createCommandEncoder()
    upload.set(new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, size), used)
    pending.copyBufferToBuffer(staging, used, buffer, offset, size)
    used += size
  }
  // Pulls depend on the preceding dab. Submit one ordered dispatch per
  // step, sharing a single aligned uniform upload for the whole packet.
  const pulls = [], counts = new Uint32Array(128)
  const stride = Math.max(64, d.limits.minUniformBufferOffsetAlignment)
  let steps
  function washPulls(s) {
    d.queue.writeBuffer(hairs, 0, s.hairs)
    steps ??= alloc(stride * counts.length, UNIFORM)
    const data = new ArrayBuffer(steps.size)
    const ints = new Int32Array(data), floats = new Float32Array(data)
    const b = s.brush
    const shape = b.medium === 'oil' && b.target !== 'wash' && b.smear === 'ripple' && b.shape === 'knife'
      ? 'round' : b.shape
    function prepare(n, prev, p, r) {
      counts[n] = 0
      const dx = p.x - prev.x, dy = p.y - prev.y, length = Math.hypot(dx, dy)
      const sx = Math.round(dx), sy = Math.round(dy)
      const extent = r * (shape === 'fan' ? 1.48 : 1.16)
      const x0 = Math.max(0, -sx, Math.floor(prev.x - extent))
      const y0 = Math.max(0, -sy, Math.floor(prev.y - extent))
      const x1 = Math.min(l.width, l.width - sx, Math.ceil(prev.x + extent))
      const y1 = Math.min(l.height, l.height - sy, Math.ceil(prev.y + extent))
      const w = x1 - x0, h = y1 - y0
      if (w <= 0 || h <= 0) return
      fields.mark(Math.min(x0,x0+sx), Math.min(y0,y0+sy), Math.max(x1,x1+sx), Math.max(y1,y1+sy))
      const heads = w * h - Math.max(0, w - Math.abs(sx)) * Math.max(0, h - Math.abs(sy))
      const k = n * stride / 4
      ints.set([x0, y0, x1, y1, sx, sy, shapeId[shape], heads], k)
      floats.set([prev.x, prev.y, r, (b.strength ?? 72) * .01 * p.pressure, dx / length, dy / length], k + 8)
      pulls[n] ??= bind(d, ps.smudge, {
        0: cfg, 1: base[1], 4: base[4], 7: hairs, 10: { buffer: steps, offset: n * stride, size: 64 },
      })
      counts[n] = Math.ceil(heads / 64)
    }
    return {
      prepare,
      upload: n => d.queue.writeBuffer(steps, 0, data, 0, n * stride),
      draw(pass, i) {
        if (counts[i]) dispatch(pass, ps.smudge, pulls[i], counts[i])
      },
    }
  }
  function smudge(s) {
    const pull = washPulls(s)
    let n = 0
    s.contact = p => {
      const prev = s.lastContact
      if (prev && Math.hypot(p.x-prev.x, p.y-prev.y) < .75) return
      s.lastContact = p
      if (!prev) return
      if (n === counts.length) flush()
      const r = Math.max(1.05, s.brush.size * .5 * s.footprint(clamp(p.pressure)))
      pull.prepare(n++, prev, p, r)
    }
    function flush() {
      if (!n) return
      pull.upload(n)
      const enc = d.createCommandEncoder()
      const pass = enc.beginComputePass()
      for (let i = 0; i < n; i++) pull.draw(pass, i)
      pass.end()
      d.queue.submit([enc.finish()])
      n = 0
    }
    return flush
  }
  let strongest, blotGroup, nozzleGroup
  function stroke(s, replay = false) {
    const b = s.brush
    if (s.tool === 'smudge') {
      submit()
      return smudge(s)
    }
    if (replay && !upload) {
      upload = new Uint8Array(256 * 1024)
      staging = alloc(upload.length, GPUBufferUsage.COPY_SRC)
    }
    write(hairs, 0, s.hairs)
    const blow = s.tool === 'blow', erase = s.tool === 'erase'
    const blot = erase || s.tool === 'lift' || s.tool === 'dry'
    if (blow) nozzleGroup ??= bind(d, ps.nozzle, { ...contact, 11: fields.air.buffer() })
    let reset = blot
    if (blot && !strongest) {
      strongest = alloc(base[2].size)
      blotGroup = bind(d, ps.blot, { ...contact, 5: traps, 9: strongest })
    }
    const dirty = b.dirty && s.tool === 'paint'
    meta[3] = !dirty ? 0 : s.washTip ? washBands : 1
    if (dirty) {
      const initial = s.washTip?.held ?? new Float32Array([...s.ink, s.metal])
      write(packet, 0, new Float32Array(s.refill))
      write(packet, held, initial)
      write(packet, tip, initial)
      // Only the stained tips leave the GPU, once at lift.
      flush.residue = async () => {
        submit()
        const result = d.createBuffer({ size: initial.byteLength, usage: GPUBufferUsage.MAP_READ | COPY_DST })
        try {
          const enc = d.createCommandEncoder()
          enc.copyBufferToBuffer(packet, tip, result, 0, initial.byteLength)
          d.queue.submit([enc.finish()])
          await result.mapAsync(GPUMapMode.READ)
          const stain = new Float32Array(result.getMappedRange())
          return s.washTip ? liftTufts(stain, washBands) : Array.from(stain)
        } finally {
          result.destroy()
        }
      }
    }
    let n = 0,
      left = l.width,
      top = l.height,
      right = 0,
      bottom = 0
    s.contact = (p, first, prior = 0) => {
      const pressure = clamp(p.pressure)
      const radius = (f) => s.radius(f)
      const r = radius(pressure),
        expansion = prior ? (r / radius(prior)) ** 2 : 0
      const water = b.water * 0.01
      const shape = s.tool === 'paint' ? b.shape : 'round'
      const gran = (b.granulation ?? defaultBrush.granulation) * 0.01 * Math.min(1, 0.35 + tooth * 0.7)
      if (n >= 64 || (n > 0 && (Math.abs(p.x - left) > 3 * r + 48 || Math.abs(p.y - top) > 3 * r + 48)))
        flush()
      values.set(
        [
          p.x,
          p.y,
          r,
          s.tx,
          s.ty,
          prior,
          expansion,
          pressure,
          shape === 'rigger' ? 0 : Math.min(0.24, 0.8 / r + (b.medium === 'oil' ? 0.086 : 0.083)),
          Math.max(1 / r, shape === 'wash' ? 0.67 : shape === 'round' ? 0.56 - 0.41 * water : .22),
          Math.max(6, Math.min(253, b.size * (shape === 'dry' ? .64 : 1.24))),
          tooth,
          water,
          b.load * 0.01 * s.remainingPaint,
          gran,
          (b.grainDensity ?? defaultBrush.grainDensity) * 0.01,
          ...s.ink,
          s.metal,
          +first,
          shapeId[shape],
          erase ? 2 : +(s.tool === 'wet' || s.tool === 'dry'),
          s.tool === 'lift' ? (b.strength ?? 72) / 100 : (b.power ?? 100) / 100,
        ],
        24 * n++,
      )
      const m = r * (shape === 'fan' ? 1.46 : shape === 'flat' ? 1.28 : 1.14) + 1
      left = Math.min(left, Math.floor(p.x - m))
      top = Math.min(top, Math.floor(p.y - m))
      right = Math.max(right, Math.ceil(p.x + m))
      bottom = Math.max(bottom, Math.ceil(p.y + m))
    }
    function flush() {
      if (!n) return
      left = Math.max(0, left)
      top = Math.max(0, top)
      right = Math.min(right, l.width)
      bottom = Math.min(bottom, l.height)
      if (left < right && top < bottom) {
        // The dispatch rounds outward to complete 8 px workgroups.
        fields.mark(left, top, Math.min(l.width,right+7), Math.min(l.height,bottom+7))
        meta.set([left, top, n])
        write(packet, reservoir, payload, 16 + 96 * n)
        const enc = pending ?? d.createCommandEncoder()
        if (reset) {
          enc.clearBuffer(strongest)
          reset = false
        }
        const pass = enc.beginComputePass()
        if (dirty) {
          dispatch(pass, ps.pickup, pickup, n)
          dispatch(pass, ps.reload, reload, 1)
        }
        if (blow) fields.air.touch(left, top, Math.min(l.width,right+7), Math.min(l.height,bottom+7))
        dispatch(pass, blow ? ps.nozzle : blot ? ps.blot : ps.mark, blow ? nozzleGroup : blot ? blotGroup : group,
          Math.ceil((right - left) / 8), Math.ceil((bottom - top) / 8))
        pass.end()
        if (pending) contacts++
        else d.queue.submit([enc.finish()])
      }
      n = 0
      left = l.width
      top = l.height
      right = bottom = 0
    }
    flush.addsWater = s.tool === 'wet' || (s.tool === 'paint' && b.water > 0)
    return flush
  }
  return {
    stroke,
    submit,
    washPulls,
    close() {
      for (const b of owned) b.destroy()
    },
  }
}
export function canDab(cmd, layer, extended = true) {
  if (cmd.kind !== 'stroke') return false
  const b = cmd.brush
  if (extended) {
    if (cmd.tool === 'lift' || cmd.tool === 'wet' || cmd.tool === 'blow') return true
    if (cmd.tool === 'erase' && b.power !== undefined) return ![...layer.tiles.values()].some(t => t.oil)
    if (cmd.tool === 'smudge' && b.target !== 'oil' && !(b.medium === 'oil' && b.scrape))
      return b.target === 'wash' || ![...layer.tiles.values()].some(t => t.oil)
    // Drying above relief also pins the remaining wash into neighbouring wells.
    if (cmd.tool === 'dry' && b.medium === 'watercolor' && b.power !== undefined)
      return ![...layer.tiles.values()].some(t => t.oil)
  }
  if (b.medium !== 'watercolor') return false
  if (cmd.tool === 'wet') return true
  // Old dirty strokes did their pickup on the CPU even when a later
  // downhill step in the same log entry ran on the GPU.
  return cmd.tool === 'paint' && (!b.dirty || b.contactVersion >= 2) &&
    (extended ? shapeId[b.shape] <= shapeId.dry || b.shape === 'rigger' : ['round', 'wash'].includes(b.shape))
}
