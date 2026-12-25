import { prepare, engine, floats } from '../kernel.ts'
import { prepareEnvironment } from '../environment.ts'
import orientation from './guide.wgsl?raw'
import common from './common.wgsl?raw'
import moved from './moved.wgsl?raw'
import flow from './flow.wgsl?raw'
import shade from './shade.wgsl?raw'
import uploadShader from './upload.wgsl?raw'
import proof from './proof.wgsl?raw'
import gatherView from './gather.wgsl?raw'
import dab from './dab.wgsl?raw'
import smudgeShader from './smudge.wgsl?raw'
import overlay from './wetness.wgsl?raw'
import compact from './compact.wgsl?raw'
import { tiltPrograms } from './incline.js'

export async function pipelines(d, source, entries, preamble = common) {
  const module = d.createShaderModule({ label: entries.join(' '), code: preamble + '\n' + source })
  return Promise.all(
    entries.map((entryPoint) =>
      d.createComputePipelineAsync({ label: entryPoint, layout: 'auto', compute: { module, entryPoint } }),
    ),
  )
}
export function bind(d, p, bindings, samplers = {}) {
  const entries = Object.entries(bindings).map(([key, b]) => ({
    binding: +key,
    resource: b.createView ? b.createView() : b.buffer ? b : { buffer: b },
  }))
  for (const [key, sampler] of Object.entries(samplers)) entries.push({ binding: +key, resource: sampler })
  return d.createBindGroup({ layout: p.getBindGroupLayout(0), entries })
}
export function dispatch(pass, pipeline, group, x, y = 1, z = 1) {
  pass.setPipeline(pipeline)
  pass.setBindGroup(0, group)
  pass.dispatchWorkgroups(x, y, z)
}
export function indirect(pass, pipeline, group, buffer, offset) {
  pass.setPipeline(pipeline)
  pass.setBindGroup(0, group)
  pass.dispatchWorkgroupsIndirect(buffer, offset)
}
export function textureData(id) {
  prepare(id)
  const p = new Float32Array(512 * 512 * 4)
  for (const [k, c] of [0, 1, 11, 2].entries()) {
    const offset = engine.buffer(c) / 4
    for (let i = 0; i < p.length / 4; i++) p[4 * i + k] = floats[offset + i]
  }
  return p
}
export function params(l, ...vectors) {
  const cfg = new ArrayBuffer(64)
  new Uint32Array(cfg).set([l.width, l.height, l.cols, Math.ceil(l.height / 64)])
  vectors.forEach((v, i) => new Float32Array(cfg).set(v, 4 + 4 * i))
  return cfg
}

export function rigData(light) {
  prepareEnvironment(light.environment, light.polish)
  const result = new Float32Array(2 * 65536 + 8192)
  for (const [j, k] of [15, 18, 3].entries()) {
    const pos = engine.buffer(k) / 4
    result.set(floats.subarray(pos, pos + (j === 2 ? 8192 : 65536)), j * 65536)
  }
  return result
}
export function taps(lx, ly, depth) {
  const buffer = new ArrayBuffer(48 * 32),
    i32 = new Int32Array(buffer),
    f32 = new Float32Array(buffer)
  const s = lx * lx + ly * ly,
    slope = Math.sqrt(Math.max(0.003, 1 - s) / s)
  let n = 0
  function ray(x, y) {
    const v = Math.abs(y) > Math.abs(x),
      a = v ? y : x,
      b = v ? x : y
    const skew = b / Math.abs(a),
      step = Math.hypot(1, skew)
    for (let i = 1; i * step < 32; i += i >= 15 ? 3 : 1) {
      const d = i * step,
        lo = Math.floor(skew * i),
        major = i * Math.sign(a)
      const fade = ((1 - d / 32) * (1 + d * 0.006)) / (1 + 0.083 * d)
      i32.set(v ? [lo, major, 1, 0] : [major, lo, 0, 1], 8 * n)
      f32.set(
        [skew * i - lo, (slope * d + 0.09) / depth, (fade * depth) / (0.71 + d * 0.19), fade],
        8 * n + 4,
      )
      n++
    }
    return n
  }
  const ends =
    !s || !depth
      ? [0, 0, 0]
      : [0, ray(lx - 0.093 * ly, ly + 0.093 * lx), ray(lx + 0.093 * ly, ly - 0.093 * lx)]
  return { buffer, ends }
}

const screen = `
@group(0) @binding(0) var image:texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) id:u32)->@builtin(position) vec4f{
 let q=vec2u((id<<1u)&2u,id&2u);
 return vec4f(vec2f(q)*2.-1.,0.,1.);
}
@fragment fn fs(@builtin(position) p:vec4f)->@location(0) vec4f{
 let c=textureLoad(image,vec2i(p.xy),0);
 return vec4f(c.rgb*c.a,c.a);
}`
export async function compile(d) {
  const format = navigator.gpu.getPreferredCanvasFormat()
  const module = d.createShaderModule({ code: screen })
  const display = (fragment, entryPoint) => d.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: { module: fragment, entryPoint, targets: [{ format }] },
  })
  const [
    [capture, gather, advance, ordered, wet, fade],
    [trace, lighting],
    [mark, pickup, reload, blot, smudge, nozzle, dryPaper],
    [tally, save, restore, compare, packChanges, flip, occupancy],
    [upload],
    inclination,
    present,
    wetness,
  ] = await Promise.all([
    pipelines(d, flow, ['capture', 'gather', 'advance', 'ordered', 'wet', 'fade']),
    pipelines(d, shade, ['shadows', 'shade']),
    pipelines(d, dab + '\n' + smudgeShader, ['mark', 'pickup', 'reload', 'blot', 'smudge', 'nozzle', 'dryPaper']),
    pipelines(d, compact, ['tally', 'save', 'restore', 'compare', 'packChanges', 'flip', 'occupancy'], ''),
    pipelines(d, uploadShader, ['upload']),
    tiltPrograms(d, common),
    display(module, 'fs'),
    display(d.createShaderModule({ code: common + '\n' + overlay }), 'wetness'),
  ])
  const listeners = new Set()
  d.lost.then((e) => listeners.forEach((fn) => fn(e)))
  return {
    d,
    listeners,
    format,
    upload,
    capture,
    gather,
    advance,
    ordered,
    wet,
    trace,
    shade: lighting,
    wetness,
    nozzle,
    dryPaper,
    fade,
    blot,
    smudge,
    mark,
    pickup,
    reload,
    tally,
    save,
    restore,
    compare,
    packChanges,
    flip,
    occupancy,
    inclination,
    present,
  }
}
// The tile list in moved.wgsl
export const listBytes = 32 + 342 * 16
const guides = new WeakMap()
export function guideProgram(d) {
  if (!guides.has(d)) guides.set(d, pipelines(d, orientation, ['orientation'], common + '\n' + moved))
  return guides.get(d)
}
const printers = new WeakMap()
export function proofProgram(d) {
  if (!printers.has(d))
    printers.set(
      d,
      pipelines(d, shade + '\n' + proof, ['proof'], common + '\n' + moved).then(([p]) => p),
    )
  return printers.get(d)
}
const gathers = new WeakMap()
export function gatherProgram(d) {
  if (!gathers.has(d)) gathers.set(d, pipelines(d, gatherView, ['gather'], common + '\n' + moved))
  return gathers.get(d)
}
let shared
export function programs() {
  if (!navigator.gpu || typeof Float16Array === 'undefined') return Promise.resolve()
  return (shared ??= (async () => {
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return
    const d = await adapter.requestDevice()
    d.lost.then(() => {
      shared = undefined
    })
    try {
      return await compile(d)
    } catch (e) {
      d.destroy()
      throw e
    }
  })())
}
