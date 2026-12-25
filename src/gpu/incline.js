import { bind, dispatch, indirect, pipelines } from './device.js'
import gravity from './gravity.wgsl?raw'
import stream from './stream.wgsl?raw'

const kernels = [
  'plan',
  'even',
  'odd',
  'pressure',
  'peaks',
  'qualify',
  'continuity',
  'outlets',
  'reserve',
  'streams',
]
export async function tiltPrograms(d, prefix) {
  const ps = await pipelines(d, gravity + '\n' + stream, kernels, prefix)
  return Object.fromEntries(kernels.map((k, i) => [k, ps[i]]))
}

export const pathStart = 30992
export const runBytes = pathStart + 192 * 512 * 8
export function incline(d, ps, base, capacity, alloc, list, traps, flowTiles, wetTiles) {
  const desc = new ArrayBuffer(48),
    slope = alloc('direction', 48, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
  const flux = alloc('outflow', (capacity + 1) * 4096 * 4)
  const pools = alloc('pools', (capacity + 1) * 64 * 24)
  const buffers = { ...base, 5: slope, 6: flux, 7: pools, 8: list, 9: flux, 10: traps, 11: flowTiles, 13: wetTiles }
  const using = (name, ids) => bind(d, ps[name], Object.fromEntries(ids.map((i) => [i, buffers[i]])))
  const groups = {
    plan: using('plan', [0, 1, 3, 4, 5, 6, 7, 13]),
    even: using('even', [0, 1, 4, 5, 6, 13]),
    odd: using('odd', [0, 1, 4, 5, 6, 13]),
    pressure: using('pressure', [0, 3, 4, 5, 7]),
    peaks: using('peaks', [0, 4, 7, 8]),
    qualify: using('qualify', [0, 4, 5, 7, 8]),
    continuity: using('continuity', [0, 1, 4, 8]),
    outlets: using('outlets', [0, 3, 4, 5, 7, 8]),
    reserve: using('reserve', [0, 1, 3, 4, 5, 7, 8, 9]),
    streams: using('streams', [0, 1, 3, 4, 5, 8, 9, 10, 11]),
  }
  function step(enc, pass, tick, x, y, g, absorb, water, count) {
    const vertical = +(Math.abs(y) >= Math.abs(x)),
      ratio = Math.min(Math.abs(x), Math.abs(y)) / Math.max(Math.abs(x), Math.abs(y))
    const dist = (x && y) || tick & 1 ? 5 : 4
    const minor = Math.floor((tick + 1) * dist * ratio) - Math.floor(tick * dist * ratio)
    const dx = Math.sign(x) * (vertical ? minor : dist),
      dy = Math.sign(y) * (vertical ? dist : minor)
    new Int32Array(desc).set([dx, dy, vertical, (tick >> 1) & 1])
    new Float32Array(desc).set(
      [
        x / g,
        y / g,
        (0.73 * (g - 0.12)) / Math.sqrt(absorb * (1 + ratio ** 2)),
        0.44 + 0.0112 * water.dripSize,
        0.42 + 0.0116 * water.dripLength,
      ],
      4,
    )
    d.queue.writeBuffer(slope, 0, desc)
    function run(name, n = 1, z = count) {
      dispatch(pass, ps[name], groups[name], n, n, z)
    }
    const wet = (name) => indirect(pass, ps[name], groups[name], wetTiles, 12)
    wet('plan')
    if (g > 0.12) {
      wet('even')
      wet('odd')
    }
    if (water.drips) {
      dispatch(pass, ps.continuity, groups.continuity, 192)
      run('pressure')
      run('peaks')
      dispatch(pass, ps.qualify, groups.qualify, 16)
      run('outlets', 1, 1)
      pass.end()
      enc.clearBuffer(flux)
      pass = enc.beginComputePass()
      dispatch(pass, ps.reserve, groups.reserve, 192)
      dispatch(pass, ps.streams, groups.streams, 192)
    }
    pass.end()
  }
  return { step, list, pools }
}
