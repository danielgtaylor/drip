import { airStamp, copyAir, restoreAir, cpuWind } from './air.js'
import { bind, dispatch } from './device.js'
import { Tile, N } from '../paint.ts'
import { runBytes, pathStart } from './incline.js'

// Persistent channels follow the advancing contact, even across a switch
// to a smudge, a CPU brush, or a saved session. Offsets match List in gravity.
const fields = [
  'x',
  'y',
  'sx',
  'sy',
  'originX',
  'originY',
  'vx',
  'vy',
  'nx',
  'ny',
  'span',
  'radius',
  'volume',
  'pinning',
  'steering',
]
const runsAt = 8208,
  nodesAt = pathStart - 192 * 4
export function packRuns(runs) {
  const buf = new ArrayBuffer(runBytes)
  const header = new Uint32Array(buf)
  header[1] = runs.length
  runs.forEach((run, j) => {
    const at = runsAt + 64 * j
    new Float32Array(buf, at, 15).set(fields.map((f) => run[f] ?? 0))
    header[at / 4 + 15] = j
    const track = run.channel ?? [run.originX, run.originY, run.x, run.y]
    header[nodesAt / 4 + j] = track.length / 2
    new Float32Array(buf, pathStart + 4096 * j, 1024).set(track)
  })
  return buf
}
export function unpackRuns(buf) {
  const runs = []
  const header = new Uint32Array(buf)
  for (let j = 0; j < header[1]; j++) {
    const at = runsAt + j * 64
    const data = new Float32Array(buf, at, 15)
    const run = Object.fromEntries(fields.map((f, k) => [f, data[k]]))
    if (run.volume <= 0) continue
    const id = header[at / 4 + 15]
    run.channel = Array.from(new Float32Array(buf, pathStart + id * 4096, header[nodesAt / 4 + id] * 2))
    runs.push(run)
  }
  return runs
}

export async function read(d, enc, buffers) {
  const size = buffers.reduce((n, b) => n + b.size, 0)
  const target = d.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
  let at = 0
  for (const b of buffers) {
    enc.copyBufferToBuffer(b, 0, target, at, b.size)
    at += b.size
  }
  d.queue.submit([enc.finish()])
  try {
    await target.mapAsync(GPUMapMode.READ)
    at = 0
    const data = target.getMappedRange()
    return buffers.map((b) => data.slice(at, (at += b.size)))
  } finally {
    target.destroy()
  }
}

// Clear the seven wash channels in one pass, retaining oil height.
// A typed-array fill per pixel is expensive on mixed-media sheets.
export function clearWash(tile) {
  tile.masked = false
  const a = tile.data
  if (!tile.oil) a.fill(0)
  else {
    for (let i = 0; i < a.length; i += 8)
      a[i] = a[i + 1] = a[i + 2] = a[i + 3] = a[i + 4] = a[i + 5] = a[i + 6] = 0
  }
  tile.wind = tile.damp = tile.traps = undefined
}

// The film is the only mutable material while the GPU owns a layer.
// Empty water, dye and moisture are skipped. Static impasto stays in place.
export async function snapshot(page) {
  const { ps, layer, state, damp, traps, list, count, tick, wet } = page
  const { d } = ps
  const alloc = (size) =>
    d.createBuffer({
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })
  const total = alloc(4),
    index = alloc(count * 1024)
  const base = { 1: state, 2: damp, 3: index }
  const scan = d.createCommandEncoder()
  const tally = scan.beginComputePass()
  dispatch(tally, ps.tally, bind(d, ps.tally, { ...base, 0: total }), 128, count)
  tally.end()
  const [size] = await read(d, scan, [total])
  total.destroy()
  const length = new Uint32Array(size)[0]
  const saved = alloc(Math.max(1, length) * 24),
    grain = alloc(traps.size),
    channels = alloc(list.size)
  const air = airStamp(page.air)
  const buffers = [index, saved, grain, channels]
  if (air.size) buffers.push(alloc(air.size))
  const enc = d.createCommandEncoder()
  const pass = enc.beginComputePass()
  dispatch(pass, ps.save, bind(d, ps.save, { ...base, 4: saved }), 32, count)
  pass.end()
  copyAir(enc, page.air, air, buffers[4])
  enc.copyBufferToBuffer(traps, 0, grain, 0, grain.size)
  enc.copyBufferToBuffer(list, 0, channels, 0, channels.size)
  d.queue.submit([enc.finish()])
  let archive
  function dispose() {
    for (const b of buffers) b.destroy()
  }
  function cool() {
    return (archive ??= read(d, d.createCommandEncoder(), buffers).finally(dispose))
  }
  return {
    layer,
    seal: (p) => (archive ? undefined : seal(p, buffers, tick, wet, air)),
    bytes: buffers.reduce((n, b) => n + b.size, 0),
    cool,
    dispose,
    get resident() {
      return !archive
    },
    restore(p) {
      const enc = d.createCommandEncoder()
      const pass = enc.beginComputePass()
      dispatch(
        pass,
        ps.restore,
        bind(d, ps.restore, { 1: p.state, 2: p.damp, 3: index, 4: saved }),
        32,
        count,
      )
      pass.end()
      restoreAir(enc, p.air, air, buffers[4])
      enc.copyBufferToBuffer(grain, 0, p.traps, 0, grain.size)
      enc.copyBufferToBuffer(channels, 0, p.list, 0, channels.size)
      d.queue.submit([enc.finish()])
      p.tick = tick
      p.replaceWash(wet)
    },
    async unpack(cp, track = false) {
      const [rows, cells, grains, paths, breeze] = await cool()
      const mask = new Uint32Array(rows),
        dye = new Float16Array(cells),
        mass = new Float32Array(cells),
        sites = new Uint32Array(grains)
      const active = new Set(),
        runs = unpackRuns(paths)
      const changes = cp?.changes.get(layer)
      for (let k = 0; k < count; k++) {
        const old = layer.tiles.get(k)
        let tile, moving = false
        const start = 256 * k
        for (let r = 0; r < 128; r++) {
          const j = start + r * 2
          let which = mask[j + 1]
          if (!which) continue
          if (!tile) {
            // A wash may have started on the CPU (e.g. a lifting brush).
            // Preserve that edit's original tile before committing its flow.
            if (track) layer.before?.(k, old)
            tile = old
              ? changes
                ? old.clone()
                : old
              : new Tile((k % layer.cols) * 64, Math.floor(k / layer.cols) * 64)
            tile.revision++
            clearWash(tile)
            const offset = (k + 1) * N
            for (let i = offset / 4; i < (offset + N) / 4; i++) {
              if (!sites[i]) continue
              tile.traps = new Uint8Array(grains, offset, N).slice()
              break
            }
            tile.edges = 15
          }
          let src = mask[j] * 6
          while (which) {
            const q = r * 32 + 31 - Math.clz32(which & -which),
              dst = q * 8
            which &= which - 1
            const a = tile.data
            a[dst] = mass[src]
            a[dst + 1] = mass[src + 1]
            a[dst + 6] = mass[src + 4]
            if (a[dst + 6] < 0) tile.masked = true
            for (let c = 0; c < 4; c++) a[dst + 2 + c] = dye[2 * src + 4 + c]
            if (a[dst + 5] > 0) tile.raised = true
            if (mass[src + 5] > 0) (tile.damp ??= new Float32Array(N))[q] = mass[src + 5]
            if (a[dst] > 0 || mass[src + 5] > 0) moving = true
            src += 6
          }
        }
        if (moving) active.add(k)
        if (!tile && !old) continue
        if (!tile && track) layer.before?.(k, old)
        if (!tile && old.oil) {
          tile = changes ? old.clone() : old
          tile.revision++
          clearWash(tile)
        }
        if (tile) tile.wind = moving ? cpuWind(breeze, air.keys.indexOf(k)) : undefined
        if (changes) changes.set(k, tile)
        else {
          if (tile) layer.tiles.set(k, tile)
          else layer.tiles.delete(k)
          layer.invalidate(k)
        }
      }
      if (cp) {
        cp.active.set(layer, active)
        cp.runs.set(layer, runs)
        cp.phase.set(layer, tick & 3)
      } else {
        layer.active = active
        layer.runs = runs
        layer.phase = tick & 3
      }
    },
  }
}

// The size of a Row in compact.wgsl.
const rowBytes = 36
// A checkpoint becomes immutable at the next contact. Keep only the values
// that changed, including cells reached by a drip far outside the brush.
async function seal(page, buffers, tick, wet, air) {
  const { ps, state, damp, traps, count, list, layer } = page
  const { d } = ps
  const [index, saved, grain, channels] = buffers
  const alloc = (size) =>
    d.createBuffer({
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    })
  const info = alloc(16),
    table = alloc(count * 128 * rowBytes)
  const base = { 1: state, 2: damp, 3: index, 4: saved, 5: grain, 6: traps, 7: table }
  const enc = d.createCommandEncoder()
  const scan = enc.beginComputePass()
  dispatch(scan, ps.compare, bind(d, ps.compare, { 0: info, ...base }), 128, count)
  scan.end()
  enc.copyBufferToBuffer(channels, 4, info, 8, 4)
  enc.copyBufferToBuffer(list, 4, info, 12, 4)
  const [stats] = await read(d, enc, [info])
  const [n, changed, oldRuns, newRuns] = new Uint32Array(stats)
  info.destroy()
  const size = Math.max(1, changed) * 4
  // Packing a change to almost every cell takes time at pen-down and saves
  // little or nothing. Keep the original film unless a tenth goes away.
  const whole = saved.size + index.size + grain.size
  if (size > d.limits.maxStorageBufferBindingSize || size + n * rowBytes > whole * 0.9) {
    table.destroy()
    return
  }
  const rows = alloc(Math.max(1, n) * rowBytes),
    words = alloc(size)
  const pack = d.createCommandEncoder()
  const pass = pack.beginComputePass()
  if (n) dispatch(pass, ps.packChanges, bind(d, ps.packChanges, { ...base, 8: words }), 256, Math.ceil(n / 256))
  pass.end()
  pack.copyBufferToBuffer(table, 0, rows, 0, rows.size)
  const paths = oldRuns || newRuns ? alloc(channels.size) : null
  if (paths) pack.copyBufferToBuffer(channels, 0, paths, 0, channels.size)
  // Keep sparse velocity with the same reversible edit as the film.
  const wind = air.size ? alloc(air.size) : null
  if (wind) pack.copyBufferToBuffer(buffers[4], 0, wind, 0, air.size)
  d.queue.submit([pack.finish()])
  table.destroy()

  let parts = paths ? [rows, words, paths] : [rows, words]
  const airIndex = parts.length
  if (wind) parts.push(wind)
  const bytes = parts.slice(0, airIndex).reduce((sum, b) => sum + b.size, 0)
    + Math.max(air.size, page.air.keys.size * N * 4)
  let archive
  function dispose() {
    for (const b of parts) b.destroy()
    parts = []
  }
  return {
    layer,
    bytes,
    partial: true,
    dispose,
    get resident() {
      return !archive
    },
    cool() {
      return (archive ??= read(d, d.createCommandEncoder(), parts).finally(dispose))
    },
    async flip(p) {
      if (archive) {
        const arrays = await archive
        parts = arrays.map((a) => {
          const b = alloc(a.byteLength)
          d.queue.writeBuffer(b, 0, a)
          return b
        })
        archive = undefined
      }
      const enc = d.createCommandEncoder()
      if (n) {
        const pass = enc.beginComputePass()
        dispatch(
          pass,
          ps.flip,
          bind(d, ps.flip, { 1: p.state, 2: p.damp, 6: p.traps, 7: parts[0], 8: parts[1] }),
          256,
          Math.ceil(n / 256),
        )
        pass.end()
      }
      let tmp
      if (paths) {
        tmp = alloc(p.list.size)
        enc.copyBufferToBuffer(p.list, 0, tmp, 0, tmp.size)
        enc.copyBufferToBuffer(parts[2], 0, p.list, 0, tmp.size)
        enc.copyBufferToBuffer(tmp, 0, parts[2], 0, tmp.size)
      } else enc.clearBuffer(p.list, 0, 16)
      const nextAir = airStamp(p.air)
      const nextWind = nextAir.size ? alloc(nextAir.size) : null
      copyAir(enc, p.air, nextAir, nextWind)
      restoreAir(enc, p.air, air, parts[airIndex])
      d.queue.submit([enc.finish()])
      if (parts.length > airIndex) parts.pop().destroy()
      if (nextWind) parts.push(nextWind)
      air = nextAir
      tmp?.destroy()
      const oldTick = p.tick,
        oldWet = p.wet
      p.tick = tick
      p.replaceWash(wet)
      tick = oldTick
      wet = oldWet
    },
  }
}
