import { engine, floats, oilSpace, prepare } from './kernel.ts'
import { hairCount, tipBend, tuftCount } from './bristles.ts'
import { clamp, index, papers, pools, type Brush, type Paper, type Point, type RGB } from './materials.ts'
import { bodyCode, displace, setHeight, Wake } from './oil.ts'
import { Layer, N, SIDE, Tile, W } from './paint.ts'

// The kernel also plays back the original, pre-impasto knife. The modern
// knife, tube and scatter tools have their own swept geometry in Impasto.
const shapes = { round: 0, flat: 1, filbert: 2, fan: 3, dry: 4, knife: 5, wash: 6 } as const
export const oilShape = (shape: Brush['shape']) => shapes[shape as keyof typeof shapes]

// A new object identifies each synchronous sweep. Nothing here holds a
// reference to the layer, its preview, or the undo history.
export type OilBatch = { cols: number }
const side = 4
export const oilCacheWidth = side * SIDE
const tileBytes = engine.oilSize()

function tileBuffer(ptr: number) {
  const view = (index: number, n: number) => new Float32Array(floats.buffer, engine.oilBuffer(ptr, index), n)
  return {
    ptr,
    cells: view(0, N * 8),
    oils: view(1, N * 4),
    original: view(2, N),
    ground: view(3, N * 6),
    finishes: new Uint16Array(floats.buffer, engine.oilBuffer(ptr, 4), N),
    batch: undefined as OilBatch | undefined,
    key: -1,
    revision: -1,
  }
}
type OilBuffer = ReturnType<typeof tileBuffer>

function buffers(base: number, count: number) {
  const view = (id: number, n: number) => new Float32Array(floats.buffer, engine.brushBuffer(id), n)
  return {
    base,
    contacts: base + count * tileBytes,
    tiles: Array.from({ length: count }, (_, i) => tileBuffer(base + i * tileBytes)),
    hairs: view(0, 512),
    profile: view(1, 1025),
    tip: view(2, 1025),
    tufts: view(3, 512 * 4),
    pickup: view(4, 512 * 5),
    imprint: view(4, N * 5),
    bundle: new Float64Array(5),
    paste: view(5, 512 * 512),
    film: new Float64Array(floats.buffer, engine.brushBuffer(6), N * 4),
  }
}
let scratch: ReturnType<typeof buffers> | undefined
let loadedPaste: Float32Array | undefined

export function oilScratch(batch?: OilBatch, contactBytes = 0) {
  const count = batch ? side * side : scratch?.tiles.length ?? 1
  const base = oilSpace(tileBytes * count + contactBytes)
  if (scratch?.hairs.buffer !== floats.buffer || scratch.base !== base || scratch.tiles.length < count)
    scratch = buffers(base, count)
  return scratch
}

type Scratch = ReturnType<typeof buffers>

// Bound transfers to the rows covered by the brush. A fine line may
// make dozens of dabs on the same tile in one input event.
function copy(dest: Float32Array | Uint16Array, src: Float32Array | Uint16Array | undefined, lo: number, hi: number) {
  if (!src) dest.fill(0, lo, hi)
  else if (lo === 0 && hi === src.length) dest.set(src)
  else dest.set(src.subarray(lo, hi), lo)
}

export function readOil(
  scratch: Scratch, tile: Tile | undefined, original: Float32Array | undefined,
  lo: number, hi: number, batch: OilBatch | undefined, key: number,
) {
  let a = scratch.tiles[0]
  if (batch) {
    // A rolling square follows the brush, even when one pointer sample
    // crosses the entire canvas. All writes go straight back to the tile.
    const x = key % batch.cols, y = Math.floor(key / batch.cols)
    a = scratch.tiles[(y % side) * side + x % side]
    const revision = tile?.revision ?? -1
    if (a.batch === batch && a.key === key && a.revision === revision) return a
    a.batch = batch
    a.key = key
    a.revision = revision
    lo = 0
    hi = N
  }
  copy(a.cells, tile?.data, lo * 8, hi * 8)
  copy(a.oils, tile?.oil, lo * 4, hi * 4)
  copy(a.finishes, tile?.body, lo, hi)
  if (tile?.ground) copy(a.ground, tile.ground, lo * 6, hi * 6)
  copy(a.original, original, lo, hi)
  return a
}

// The kernel's low bits indicate contact and a retained coat. The upper
// bits count film pixels whose heights still need to pass through setHeight.
export function commitOil(a: OilBuffer, tile: Tile, hit: number, coat: boolean, lo: number, hi: number) {
  a.revision = tile.revision
  if (hit >> 2) a.batch = undefined // The host still needs to move or uncover a wash.
  copy(tile.data, a.cells, lo * 8, hi * 8)
  tile.oil ??= new Float32Array(N * 4)
  copy(tile.oil, a.oils, lo * 4, hi * 4)
  tile.raised = true
  if (coat) {
    tile.body ??= new Uint16Array(N)
    copy(tile.body, a.finishes, lo, hi)
    if (hit & 2) {
      tile.ground ??= new Float32Array(N * 6)
      copy(tile.ground, a.ground, lo * 6, hi * 6)
    }
  }
}

type OilContact = {
  batch?: OilBatch
  layer: Layer
  paper: Paper
  brush: Brush
  p: Point
  first: boolean
  press: boolean
  pressure: number
  prior: number
  expansion: number
  tx: number
  ty: number
  r: number
  curve: number
  distance: number
  charge: number
  bed: number
  ink: RGB
  metal: number
  hairs: Float32Array
  profile: Float32Array
  tip?: Float32Array
  tufts: Float32Array
  localPickup: boolean
  singleColor: boolean
  bands?: Float32Array
  paste?: Float32Array
  pasteX: number
  pasteY: number
  original?: Map<number, Float32Array>
  sharedOriginal?: Map<number, Float32Array>
  bare?: Set<number>
  wake: Wake
}

// One call per dab. Never share mutable stroke state through WASM between
// dabs: a preview, replay or another layer can use the same scratch space.
export function paintOil(c: OilContact) {
  const { layer, brush, p, r, tx, ty, pressure, first, prior, charge, wake, localPickup } = c
  const { size, shape } = brush
  const blade = shape === 'knife'
  const load = brush.load * 0.01 * charge
  prepare(c.paper)
  const a = oilScratch(c.batch)
  a.hairs.set(c.hairs)
  a.profile.set(c.profile)
  a.tufts.set(c.tufts)
  if (c.tip) a.tip.set(c.tip)
  if (c.paste && loadedPaste !== c.paste) {
    a.paste.set(c.paste)
    loadedPaste = c.paste
  }
  const count = hairCount(brush)
  const irregular = Math.min(0.24, 0.8 / r + (blade ? 0.116 : 0.086))
  const softness = Math.max(1 / r, blade ? 0.09 : shape === 'round' ? (c.tip ? 0.11 : 0.31) : 0.15)
  const deflection = Math.sin(c.distance * 0.041) * 0.55 + Math.sin(c.distance * 0.018) * 0.77
  // A pen or Force Touch trackpad may send many increasing pressure
  // samples before the first step. They describe one expanding contact.
  engine.loadBrush(
    oilShape(shape), c.press ? 2 : +first, +!!c.tip, +!!c.original, +!!brush.smear,
    brush.pickup ? (localPickup ? 2 : 1) : 0, +(brush.pickup === undefined), bodyCode(brush), c.pasteX, c.pasteY,
    p.x, p.y, tx, ty, r, pressure, prior, c.expansion, tipBend(c.curve * r, shape === 'round'),
    count, irregular, softness, deflection, load, charge, (brush.texture ?? 0) / 100,
    papers[c.paper].tooth, size, brush.thickness / 100, (brush.stiffness ?? 0) / 100, c.bed,
    c.ink[0], c.ink[1], c.ink[2], c.metal,
  )
  const margin = r * (shape === 'flat' || blade ? 1.28 : shape === 'fan' ? 1.46 : 1.14) + 1
  // Keep transfers inside the maximum reach of the longest tuft. A
  // stationary round needs its full footprint until a tangent is known.
  const strip = c.bare && (shape === 'flat' ? 0.47 : shape === 'round' && c.tip && !first ? 0.65 : 0)
  const mx = strip ? Math.min(margin, Math.abs(tx) * r * strip + Math.abs(ty) * margin + 1) : margin
  const my = strip ? Math.min(margin, Math.abs(ty) * r * strip + Math.abs(tx) * margin + 1) : margin
  const left = Math.max(0, Math.floor(p.x - mx)), right = Math.min(layer.width, Math.ceil(p.x + mx))
  const top = Math.max(0, Math.floor(p.y - my)), bottom = Math.min(layer.height, Math.ceil(p.y + my))
  for (let y0 = top & ~63; y0 < bottom; y0 += SIDE) {
    const lo = Math.max(0, top - y0) * SIDE, hi = Math.min(SIDE, bottom - y0) * SIDE
    for (let x0 = left & ~63; x0 < right; x0 += SIDE) {
      const key = layer.key(x0, y0)
      const prev = layer.tiles.get(key)
      let original = c.original?.get(key)
      const slot = readOil(a, prev, original, lo, hi, c.batch, key)
      const hit = engine.oilTile(
        slot.ptr, x0, y0, Math.max(left, x0), Math.max(top, y0), Math.min(right, x0 + SIDE), Math.min(bottom, y0 + SIDE),
        +!!prev?.ground, +!!(prev?.stain || prev?.intercoat || prev?.damp),
        +(c.singleColor && (!prev?.oil || !!c.bare?.has(key))),
      )
      // Only commit tiles where the hairs actually touched. This also
      // avoids creating undo copies, shadow work and GPU uploads on a miss.
      if (!hit) {
        slot.batch = undefined
        continue
      }
      const tile = layer.touch(key)
      if (!tile.oil) c.bare?.add(key)
      commitOil(slot, tile, hit, !!c.original, lo, hi)
      if (c.original) {
        if (!original || c.sharedOriginal?.get(key) === original) {
          original = original?.slice() ?? new Float32Array(N)
          c.original.set(key, original)
        }
        copy(original, slot.original, lo, hi)
      }
      // The kernel leaves these heights uncommitted so setHeight sees
      // the old surface when a stain is sealed or uncovered.
      for (let k = 0; k < (hit >> 2) * 4; k += 4) {
        const q = a.film[k], i = q * 8
        const next = a.film[k + 1], push = a.film[k + 2], cross = a.film[k + 3]
        let cover = 1 - push * clamp(next * 2.8)
        if (tile.data[i + W] > 0 && brush.pickup !== undefined) {
          const x = x0 + (q & 63), y = y0 + (q >> 6)
          const dx = (x + 0.5 - p.x) / r, dy = (y + 0.5 - p.y) / r
          const cluster = c.paste ? c.paste[index(x + c.pasteX, y + c.pasteY)] : 0
          const forward = first ? 0 : blade ? 0.26 : 0.22
          const outward = first ? 0.43 : 0.27
          const travel = r * (1 + 0.08 * pools[index(x, y)] + 0.046 * cluster)
          const side = brush.smear && !first ? (cross < 0 ? -0.93 : 0.93) - 0.59 * cross : 0
          const u = clamp(x + travel * (tx * forward + (side ? -ty * side : dx * outward)), 0, layer.width - 1)
          const v = clamp(y + travel * (ty * forward + (side ? tx * side : dy * outward)), 0, layer.height - 1)
          const fraction = (1 - cover) * Math.min(1, (1.1 + next) / tile.data[i + W])
          wake.push(tile.data, i, u, v, fraction)
          cover = 1 - fraction
        }
        displace(tile, i, 1 - cover)
        setHeight(tile, i, next)
      }
    }
  }
  wake.flush(layer)
  if (brush.pickup === undefined) c.tufts.set(a.tufts)
  let imprint: Float32Array | undefined
  const picked = !!engine.brushPicked()
  if (localPickup && c.press) {
    if (picked) imprint = a.imprint.slice()
  } else if (localPickup) {
    if (picked || !c.singleColor) exchangePigment(c, a, load)
  } else if (brush.pickup) {
    // Each tuft samples the entire leading edge before taking on any
    // of its colour, independent of the order we visit the tiles.
    const pickup = a.pickup
    const amount = brush.pickup / 100
    const reload = (0.17 - amount * 0.15) * load
    // The round's fine hairs share a wet load within a few pixels of
    // one another. Slide one sum of pigment and mass across the tip, so
    // turning a corner never exposes a stripe of unsampled hairs.
    const round = shape === 'round' && !!c.tip
    const radius = round ? Math.max(2, Math.round(count * 0.035)) : 0
    const length = round ? Math.min(512, Math.ceil(count * 1.98 + 8)) : 512
    const bundle = a.bundle
    if (radius) {
      bundle.fill(0)
      for (let j = 0; j < radius * 5; ++j) bundle[j % 5] += pickup[j]
    }
    // A tuft absorbs quickly on contact. Once saturated it carries the
    // mix past the far edge instead of replacing it at each dab.
    const rate = (0.043 + 0.51 * clamp(1 - c.distance / size)) * amount
    for (let i = 0; i < length; i++) {
      if (radius) {
        for (let k = 0; k < 5; ++k) {
          if (i + radius < length) bundle[k] += pickup[(i + radius) * 5 + k]
          if (i > radius) bundle[k] -= pickup[(i - radius - 1) * 5 + k]
        }
      }
      const n = round ? (bundle[4] > 1e-9 ? bundle[4] : 0) : pickup[i * 5 + 4]
      const affinity = clamp(0.12 + 1.45 * c.hairs[round ? i >> 3 : i], 0.15, 1.31)
      const take = round
        ? rate * (0.32 + 0.89 * affinity) * clamp(n / ((2 * radius + 1) * r * 0.029))
        : affinity * amount * clamp(n / Math.max(1, r * 0.14)) * (0.74 - 0.32 * load)
      for (let k = 0; k < 4; k++) {
        const j = i * 4 + k,
          held = c.tufts[j]
        const color = c.bands?.[j] ?? (k === 3 ? c.metal : c.ink[k])
        const picked = n > 0 ? (round ? bundle[k] : pickup[i * 5 + k]) / n : held
        c.tufts[j] = held + take * (picked - held) + reload * (color - held)
      }
    }
  }
  return { deposited: engine.brushVolume(), bed: engine.brushBed(), imprint, picked }
}

type Tip = Pick<OilContact, 'brush' | 'tufts' | 'r' | 'hairs' | 'profile' | 'bands' | 'ink' | 'metal' | 'first' | 'curve'>

// A tap can come down on two colors before we know which way it will
// travel. Project that initial footprint across the first tangent once.
export function orientPickup(imprint: Float32Array, tx: number, ty: number, tip: Tip) {
  const a = oilScratch()
  a.pickup.fill(0)
  const count = tuftCount(tip.brush)
  for (let q = 0; q < N; q++) {
    if (!imprint[q * 5 + 4]) continue
    const x = (q % SIDE + 0.5) / SIDE - 0.5
    const y = (Math.floor(q / SIDE) + 0.5) / SIDE - 0.5
    const slot = clamp(0.5 + y * tx - x * ty) * count
    const j = Math.floor(slot), f = slot - j
    for (let k = 0; k < 5; k++) {
      const v = imprint[q * 5 + k]
      a.pickup[j * 5 + k] += v * (1 - f)
      a.pickup[(j + 1) * 5 + k] += v * f
    }
  }
  exchangePigment(tip, a, tip.brush.load / 100, Math.round(count / SIDE))
}

// Keep pickup in the same curved brush coordinates used to deposit pigment.
// A dab exposes about 0.132 radii of new bed. Normalize by the swept area
// per tuft so a 300 px brush doesn't saturate faster than a 30 px one.
function exchangePigment(c: Tip, scratch: Scratch, load: number, footprint = 1) {
  const { brush, tufts, r, hairs, profile, bands } = c
  const { pickup, bundle } = scratch
  const amount = brush.pickup! / 100
  const count = tuftCount(brush)
  // Share pigment only within about a pixel. Several fine hairs often
  // land between pixel centres, especially at low pressure.
  const radius = Math.max(footprint, clamp(Math.round(count / (2 * r)), 1, 4))
  const area = (2 * radius + 1) * r * r / count * (c.first ? 1.3 : 0.22)
  const uptake = (c.first ? 2.1 : 1) * amount * (0.91 + 0.62 * amount - 0.36 * load)
  const feed = c.first ? 0 : load * (0.084 - 0.06 * amount)
  bundle.fill(0)
  if (amount) for (let j = 0; j < radius * 5; ++j) bundle[j % 5] += pickup[j]
  for (let i = 0; i < count + 4; ++i) {
    if (amount) {
      for (let k = 0; k < 5; ++k) {
        if (i + radius < 512) bundle[k] += pickup[(i + radius) * 5 + k]
        if (i > radius) bundle[k] -= pickup[(i - radius - 1) * 5 + k]
      }
    }
    // The longer crowns reach deeper into wet paint. Vary retention
    // smoothly inside each crown so adjacent streaks fade independently.
    const u = i * 0.14 + 0.24 * c.curve * r
    const h = Math.max(0, Math.floor(u))
    const hair = hairs[h] + (hairs[h + 1] - hairs[h]) * (u - h)
    const crown = profile[Math.min(1024, Math.floor(i * 1024 / count))]
    const affinity = clamp(0.47 + 1.18 * (hair - 0.5) + 1.1 * (crown - 1) + 0.34 * (hairs[i] - 0.5))
    const mass = bundle[4]
    const take = mass > 1e-8 ? Math.min(0.73, uptake * (0.15 + 1.56 * affinity) * mass / (mass + area)) : 0
    const reload = feed * (1.66 - 1.28 * affinity) * (1 - take)
    for (let k = 0; k < 4; ++k) {
      const j = i * 4 + k, held = tufts[j]
      const fresh = bands?.[j] ?? (k === 3 ? c.metal : c.ink[k])
      const picked = take ? bundle[k] / mass : held
      tufts[j] = held + take * (picked - held) + reload * (fresh - held)
    }
  }
}
