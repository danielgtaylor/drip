import { bind, dispatch, indirect } from './device.js'
import { N } from '../paint.ts'

const tileBytes = 4 * N
const lifetime = 68 // 2.5 * .91^68 falls below the solver's .005 cutoff

// Packed velocity is allocated only on first use. Only tiles inside a
// recent nozzle footprint travel with an undo film or a CPU handoff.
export function airField(d, ps, layer, alloc, base, traps, halo) {
  const uniform = { ...base, 5: traps, 6: halo }
  let velocity, fading, blowing
  const still = bind(d, ps.advance, { ...uniform, 8: alloc('still air', 4) })
  const flow = {
    keys: new Set(), steps: 0,
    buffer() {
      if (!velocity) {
        velocity = alloc('wind', base[2].size)
        fading = bind(d, ps.fade, { 8: velocity })
        blowing = bind(d, ps.advance, { ...uniform, 8: velocity })
      }
      return velocity
    },
    touch(left, top, right, bottom) {
      for (let y = top & ~63; y < bottom; y += 64)
        for (let x = left & ~63; x < right; x += 64) flow.keys.add(layer.key(x,y))
      flow.steps = lifetime
    },
    advance(pass, count, wetTiles) {
      indirect(pass, ps.advance, flow.steps ? blowing : still, wetTiles, 0)
      // Each face must see the same wind from both sides, across
      // workgroup boundaries too. Decay only after the transport pass.
      if (flow.steps) {
        dispatch(pass, ps.fade, fading, 32, count)
        if (!--flow.steps) flow.keys.clear()
      }
    },
    reset(enc) {
      if (velocity) enc.clearBuffer(velocity)
      flow.steps = 0
      flow.keys.clear()
    },
    reload() {
      if (velocity) {
        const enc = d.createCommandEncoder()
        flow.reset(enc)
        d.queue.submit([enc.finish()])
      }
      for (const [key, t] of layer.tiles) if (t.wind) {
        flow.keys.add(key)
        flow.steps = lifetime
        d.queue.writeBuffer(flow.buffer(), (key+1)*tileBytes, new Float16Array(t.wind))
      }
    },
  }
  return flow
}
export function airStamp(air) {
  const keys = [...air.keys]
  return { keys, steps: air.steps, size: keys.length * tileBytes }
}
export function copyAir(enc, air, stamp, dest, offset = 0) {
  stamp.keys.forEach((key,i) =>
    enc.copyBufferToBuffer(air.buffer(), (key+1)*tileBytes, dest, offset + i*tileBytes, tileBytes))
}
export function restoreAir(enc, air, stamp, source) {
  air.reset(enc)
  air.steps = stamp.steps
  stamp.keys.forEach((key,i) => {
    air.keys.add(key)
    enc.copyBufferToBuffer(source, i*tileBytes, air.buffer(), (key+1)*tileBytes, tileBytes)
  })
}
export function cpuWind(data, i, offset = 0) {
  if (i < 0) return
  const pairs = new Float16Array(data, offset+i*tileBytes, N*2)
  for (let j = 0; j < pairs.length; j += 2)
    if (Math.abs(pairs[j])+Math.abs(pairs[j+1]) > .005) return new Float32Array(pairs)
}
