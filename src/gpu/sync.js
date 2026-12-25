import { copyAir, cpuWind } from './air.js'
import { bind, dispatch } from './device.js'
import { clearWash, read, unpackRuns } from './film.js'
import { N, Tile } from '../paint.ts'
import { decodeFilm, returnFilm, sameFilm } from './transfer.js'

// Synchronizing an editable layer has different requirements from storing
// an undo film. Map only touched tiles and decode them directly into the
// CPU planes, without making a second copy of the whole compact snapshot.
const bytes = 29 * N
const batch = 160
export async function syncFilm(page, track = false) {
  const { ps, layer, state, damp, traps, count, list, modified } = page
  const { d } = ps
  const active = new Set(layer.active)
  let keys
  const paths = !modified || page.flowed
  if (!paths) {
    keys = [...modified].sort((a, b) => a - b)
  } else {
    // Flow stamps accumulate until readback. Include contacts and fading
    // wind too. A restore or a dry command invalidates the entire map.
    // Check occupancy even for touched tiles that have become empty.
    const mask = d.createBuffer({ size: count * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    try {
      const enc = d.createCommandEncoder()
      const pass = enc.beginComputePass()
      dispatch(pass, ps.occupancy, bind(d, ps.occupancy, { 1: state, 2: damp, 9: mask }), count)
      pass.end()
      const [raw, changed] = await read(d, enc, modified ? [mask, page.flowTiles] : [mask])
      const touched = changed && new Uint32Array(changed)
      const used = new Uint32Array(raw)
      keys = []
      for (let k = 0; k < count; k++) {
        if (touched && !touched[k + 1] && !modified.has(k) && !page.uploaded.has(k) &&
            !layer.tiles.get(k)?.wind) continue
        if (used[k]) keys.push(k)
        else {
          const t = layer.tiles.get(k)
          if (t) {
            if (track) layer.before?.(k, t)
            if (t.oil) {
              t.revision++
              clearWash(t)
            } else layer.tiles.delete(k)
            layer.invalidate(k)
          }
          active.delete(k)
        }
      }
    } finally { mask.destroy() }
  }
  // Contacts alone do not edit the runoff channel list.
  for (let base = 0; base < keys.length || (base === 0 && paths); base += batch) {
    const n = Math.min(keys.length-base, batch)
    const end = n * bytes
    const air = { keys: keys.slice(base, base+n).filter(k => page.air.keys.has(k)) }
    const airOffset = end + (!base && paths ? list.size : 0)
    const target = d.createBuffer({
      label: 'film tiles', size: airOffset + air.keys.length*N*4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })
    try {
      const enc = d.createCommandEncoder()
      for (let i = 0; i < n;) {
        let j = i+1
        while (j < n && keys[base+j] === keys[base+i]+j-i) j++
        const first = (keys[base+i] + 1) * N, len = (j-i)*N
        enc.copyBufferToBuffer(state, 24*first, target, 24*i*N, 24*len)
        enc.copyBufferToBuffer(damp, 4*first, target, (24*n+4*i)*N, 4*len)
        enc.copyBufferToBuffer(traps, first, target, (28*n+i)*N, len)
        i = j
      }
      copyAir(enc, page.air, air, target, airOffset)
      if (!base && paths) enc.copyBufferToBuffer(list, 0, target, end, list.size)
      d.queue.submit([enc.finish()])
      await target.mapAsync(GPUMapMode.READ)
      const range = target.getMappedRange()
      const data = new Uint8Array(range)
      if (!base && paths) layer.runs = unpackRuns(range.slice(end,airOffset))
      for (let i = 0; i < n; i++) {
        const k = keys[base+i]
        const old = layer.tiles.get(k)
        const flags = decodeFilm(data, i*N*24)
        const moisture = new Float32Array(range, (24*n+4*i)*N, N)
        const grain = new Uint32Array(range, (28*n+i)*N, N/4)
        const wet = nonempty(moisture)
        if (wet || flags & 1) active.add(k)
        else active.delete(k)
        if (!flags && !wet && !old) continue
        const grainy = nonempty(grain)
        if (paths && old && flags && !active.has(k) && !old.damp && !old.wind && !old.traps && !grainy &&
            old.masked === !!(flags & 8) && (old.raised || !(flags & 4)) && sameFilm(old)) continue
        if (track) layer.before?.(k, old)
        if (!flags && !wet && !old?.oil) layer.tiles.delete(k)
        else {
          const tile = old ?? new Tile((k%layer.cols)*64, Math.floor(k/layer.cols)*64)
          tile.revision++
          returnFilm(tile)
          tile.masked = !!(flags & 8)
          if (flags & 4) tile.raised = true
          if (wet) {
            tile.damp ??= new Float32Array(N)
            tile.damp.set(moisture)
          } else tile.damp = undefined
          if (grainy) {
            tile.traps ??= new Uint8Array(N)
            tile.traps.set(data.subarray((28*n+i)*N, (28*n+i+1)*N))
          } else tile.traps = undefined
          tile.wind = active.has(k) ? cpuWind(range, air.keys.indexOf(k), airOffset) : undefined
          tile.edges = 15
          layer.tiles.set(k, tile)
        }
        layer.invalidate(k)
      }
    } finally { target.destroy() }
  }
  layer.active = active
  layer.phase = page.tick & 3
  if (paths) {
    page.flowed = false
    page.uploaded.clear()
    page.clearFlow()
    // The next frame finds the tiles to light again by those stamps. Name
    // them all, because a tile that has just dried is no longer active.
    page.wake()
  }
  page.modified = new Set()
}

function nonempty(plane) {
  for (let i = 0; i < plane.length; i++) if (plane[i]) return true
  return false
}
