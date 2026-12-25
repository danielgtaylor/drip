import { clamp, fibers, papers, pasteRelief, pools, texture } from '../materials.ts'
import { hairCount, spread, tipBend, tuftCount } from '../bristles.ts'
import { bodyCode } from '../oil.ts'
import { dragGeometry } from '../drag.ts'
import { N } from '../paint.ts'
import { packPaste } from './transfer.js'
import source from './oil.wgsl?raw'
import wake from './wake.wgsl?raw'

// These layouts are shared with Dab and Paste in oil.wgsl. Each uniform
// starts on a 256-byte boundary. The largest contact fits in 512² pixels.
export const tileBytes = N * 48, batch = 128, stride = 512, uniformSize = 288, maxArea = 512 * 512
export const touchedFlag = 65536, changedFlag = 131072

function encodeSmudge(ab, offset, s, p) {
  const last = s.lastContact
  if (Math.hypot(p.x - last.x, p.y - last.y) < .75) return
  s.lastContact = p
  const b = s.brush, l = s.layer
  const r = Math.max(1.05, b.size * .5 * s.footprint(clamp(p.pressure)))
  const g = dragGeometry(l, p, last, r, (b.strength ?? 72) / 100, b, s.distance, false, false)
  if (!g) return
  const bounds = [g.x0, g.y0, g.x1, g.y1]
  const u = new Uint32Array(ab, offset, stride / 4)
  const f = new Float32Array(ab, offset, stride / 4)
  u.set([0, 0, l.cols, Math.ceil(l.height / 64), ...bounds, 0, 0, 0, 0, ...bounds])
  f[19] = p.pressure
  const x = Math.floor(g.x), y = Math.floor(g.y)
  f.set([g.x - x, g.y - y, g.half, g.depth, g.ux, g.uy, g.force, g.curl], 24)
  f.set([g.relief, g.round], 46)
  u.set([g.smooth ? 2 : 3, 0, 0, g.laneCount], 48)
  f.set([x, y], 58)
  return { bounds, lanes: g.laneCount, pull: [last, p, r] }
}

// Moving and widening contacts. Stroke still owns pressure, path spacing and bends.
export function encode(ab, offset, s, p, band, prior = 0) {
  if (s.tool === 'smudge') return encodeSmudge(ab, offset, s, p)
  const { brush: b, layer: l, tx, ty, distance, curve } = s
  const round = b.shape === 'round'
  // The round's first bristle contact lays pigment with no wet drag.
  const last = s.lastContact ?? p
  s.lastContact = p
  const pressure = p.pressure
  const previous = prior ? s.radius(prior) : 0
  s.splay = Math.max(s.splay * .965, spread(pressure))
  const r = Math.max(1.05, b.size * .5 * s.splay)
  const bend = curve * r

  // Wet drag follows travel between contacts. The tip follows the slower
  // bristle tangent, so the two oriented rectangles can differ in a turn.
  const dx = p.x - last.x, dy = p.y - last.y
  const len = prior ? 0 : Math.hypot(dx, dy), ux = len ? dx / len : 1, uy = len ? dy / len : 0
  const x = (p.x + last.x) * .5 + ux * r * .045, y = (p.y + last.y) * .5 + uy * r * .045
  const depth = Math.max(1.6, r * (round ? .43 : .51))
  const span = (a, b) => Math.ceil(Math.abs(a) * depth + Math.abs(b) * r + 1)
  const sx = span(ux, uy), sy = span(uy, ux)
  const margin = r * (round ? 1.14 : 1.28) + 1
  const extent = (a, b) => Math.min(margin, Math.abs(a) * r * (round ? .65 : .47) + Math.abs(b) * margin + 1)
  const mx = extent(tx, ty), my = extent(ty, tx)

  // Either rectangle can be completely off the sheet while the other
  // still touches it. Both ends must be safe as unsigned shader bounds.
  const rect = (x0, y0, x1, y1) => [
    clamp(x0, 0, l.width), clamp(y0, 0, l.height), clamp(x1, 0, l.width), clamp(y1, 0, l.height),
  ]
  const mark = rect(Math.floor(p.x - mx), Math.floor(p.y - my), Math.ceil(p.x + mx), Math.ceil(p.y + my))
  const drag = rect(Math.floor(x) - sx, Math.floor(y) - sy, Math.ceil(x) + sx, Math.ceil(y) + sy)
  const bounds = len < .001 ? mark : [
    Math.min(mark[0], drag[0]), Math.min(mark[1], drag[1]),
    Math.max(mark[2], drag[2]), Math.max(mark[3], drag[3]),
  ]
  if (len < .001) drag.fill(0)
  if (bounds[2] <= bounds[0] || bounds[3] <= bounds[1]) return
  const area = (bounds[2] - bounds[0]) * (bounds[3] - bounds[1])
  if (area > maxArea || (band && (bounds[1] < band.top || bounds[3] > band.bottom)))
    throw Error('Invalid oil bounds ' + bounds)

  const lanes = clamp(Math.round(2 * r / 2.65), 2, 222)
  const force = Math.min(1.1, s.traction * pressure * len * (round ? 6.6 : 4.6) / depth)
  const relief = (round ? .25 : .76) + b.texture * .004
  const load = b.load * .01, skim = clamp(1 - pressure * 1.85)
  const crest = .18 + .82 * load * load
  let body = (.27 + b.thickness * .0435) * load * (.44 + .56 * pressure) * (1 - skim)
  if (round) body *= crest * (1 - (.79 - .71 * clamp((5 - r) / 3.6)) * skim)
  const count = tuftCount(b), radius = clamp(Math.round(count / (2 * r)), 1, 4)
  const amount = b.pickup * .01, reach = Math.min(178, b.size * .34)
  const origin = [p.x, p.y, x, y].map(Math.floor)

  // Rounding absolute coordinates to float can select a different hair
  // at the edge of a split brush. Encode the fractional offset from each
  // whole hair in 4.28 fixed point, modulo 16 hairs.
  const phase = (scale, bias) => {
    const gx = -ty * scale / r, gy = tx * scale / r
    const base = bias * scale + gx * (.5 + origin[0] - p.x) + gy * (.5 + origin[1] - p.y)
    return [gx, gy, base].map(v => Math.round(v * 2 ** 28))
  }
  const [gx, gy, base] = phase(reach, 1.5)
  const u = new Uint32Array(ab, offset, stride / 4)
  const f = new Float32Array(ab, offset, stride / 4)
  u.set([gx, gy, l.cols, Math.ceil(l.height / 64), ...bounds, ...mark, ...drag])
  f.set([
    p.x - origin[0], p.y - origin[1], r, pressure, tx, ty, tipBend(bend, round), skim,
    x - origin[2], y - origin[3], r, depth, ux, uy, force, Math.sin(distance * .032) * .62,
    load, body, .68 + .0052 * b.stiffness, b.texture * .01,
    hairCount(b), reach, Math.max(1 / r, round ? .11 : .15), Math.min(.24, .8 / r + .086),
    amount * (.91 + .62 * amount - .36 * load), (2 * radius + 1) * r * r / count * .22,
    load * (.084 - .06 * amount), bend,
    papers[s.paper].tooth, Math.sin(distance * .041) * .55 + Math.sin(distance * .018) * .77, relief, crest,
  ], 16)
  u.set([+round, bodyCode(b), base, lanes, count, radius, s.pasteX, s.pasteY], 48)
  f.set(origin, 56)
  u.set(phase(hairCount(b) * .99, 1), 64)
  f[68] = prior
  f[69] = previous ? (r / previous) ** 2 : 0
  return { bounds, lanes }
}

export async function pipelines(d, mixed = false) {
  const module = d.createShaderModule({ label: mixed ? 'oil over wash' : 'moving oil',
    code: mixed ? source + '\n' + wake : source })
  const bindings = mixed ? [0, 2, 5, 6, 9, 10, 11, 12] : [0, 1, 2, 3, 4, 5, 6, 7, 8]
  const layout = d.createBindGroupLayout({
    entries: bindings.map(binding => ({
      binding, visibility: GPUShaderStage.COMPUTE,
      buffer: binding === 0
        ? { type: 'uniform', hasDynamicOffset: true, minBindingSize: uniformSize }
        : { type: [2, 3, 8].includes(binding) ? 'read-only-storage' : 'storage' },
    })),
  })
  const pipelineLayout = d.createPipelineLayout({ bindGroupLayouts: [layout] })
  const entries = mixed ? ['displace', 'settle'] : ['gather', 'paint', 'feed']
  const stages = await Promise.all(entries.map(entryPoint =>
    d.createComputePipelineAsync({ layout: pipelineLayout, compute: { module, entryPoint } })))
  return { layout, stages, bindings }
}

export function grainBuffer(d, paper) {
  const maps = new Float32Array(512 * 512 * 4)
  const relief = texture(paper), paste = pasteRelief()
  for (let i = 0; i < fibers.length; i++) {
    maps[4 * i] = relief[i]
    maps[4 * i + 1] = pools[i]
    maps[4 * i + 2] = paste[i]
    maps[4 * i + 3] = fibers[i]
  }
  const grain = d.createBuffer({ size: maps.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  d.queue.writeBuffer(grain, 0, maps)
  return grain
}

// Interleave full precision colour, metal, height and two finish codes.
// The lighting buffer uses the app's ordinary compact version of this state.
export function pack(layer, first, count, original, f) {
  for (let i = 0; i < count; i++) {
    const k = first + i, t = layer.tiles.get(k)
    if (t?.oil) packPaste(t, original?.get(k), f, i * N * 12)
    else f.fill(0, i * N * 12, (i + 1) * N * 12)
  }
}
