import { engine, floats, oilSpace, prepare } from './kernel.ts'
import { hairCount, tipBend, tuftCount } from './bristles.ts'
import { clamp, index, papers, pools, type Brush, type Paper, type Point, type RGB } from './materials.ts'
import { bodyCode, displace, SET, setHeight, Wake } from './oil.ts'
import { Layer, N, SIDE, Tile, W } from './paint.ts'

// The kernel also plays back the original, pre-impasto knife. The modern
// knife, tube and scatter tools have their own swept geometry in Impasto.
const shapes = { round: 0, flat: 1, filbert: 2, fan: 3, dry: 4, knife: 5, wash: 6 } as const
export const oilShape = (shape: Brush['shape']) => shapes[shape as keyof typeof shapes]

// The tiles under the brush stay in the kernel from one dab to the next.
// A rolling square of slots follows the brush, even when one pointer sample
// crosses the entire canvas. A slot is current while it holds the same tile
// at the same revision, so previews, undo and water need not clear anything.
const side = 4
const blank = -1, stale = -2 // Revisions of a missing tile and an unusable slot.
const tileBytes = engine.oilSize()

class OilSlot {
  ref?: WeakRef<Tile>
  revision = stale
  // The stroke's own record of the heights it found. See Stroke.original.
  source?: Float32Array
  // Rows that match the tile, or are newer than it.
  lo = 0
  hi = 0
  // Whether those rows contain a set coat. No brush adds one.
  set = false
  // The tile, and its rows, that still wait for paint from this slot.
  pending?: Tile
  top = 0
  bottom = 0
  ptr = 0
  cells!: Float32Array
  oils!: Float32Array
  original!: Float32Array
  ground!: Float32Array
  finishes!: Uint16Array

  bind(ptr: number) {
    const view = (index: number, n: number) => new Float32Array(floats.buffer, engine.oilBuffer(ptr, index), n)
    this.ptr = ptr
    this.cells = view(0, N * 8)
    this.oils = view(1, N * 4)
    this.original = view(2, N)
    this.ground = view(3, N * 6)
    this.finishes = new Uint16Array(floats.buffer, engine.oilBuffer(ptr, 4), N)
  }
}

function buffers(base: number, tiles = Array.from({ length: side * side }, () => new OilSlot())) {
  const view = (id: number, n: number) => new Float32Array(floats.buffer, engine.brushBuffer(id), n)
  tiles.forEach((slot, i) => slot.bind(base + i * tileBytes))
  return {
    base,
    contacts: base + tiles.length * tileBytes,
    tiles,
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

export function oilScratch(contactBytes = 0) {
  const base = oilSpace(tileBytes * side * side + contactBytes)
  // Growing the memory replaces the views but keeps the paint. A larger
  // water workspace moves the slots, and may have overwritten them.
  if (scratch?.hairs.buffer !== floats.buffer || scratch.base !== base)
    scratch = buffers(base, scratch?.base === base ? scratch.tiles : undefined)
  return scratch
}

type Scratch = ReturnType<typeof buffers>

function copy(dest: Float32Array | Uint16Array, src: Float32Array | Uint16Array | undefined, lo: number, hi: number) {
  if (!src) dest.fill(0, lo, hi)
  else if (lo === 0 && hi === src.length) dest.set(src)
  else dest.set(src.subarray(lo, hi), lo)
}

// Read only the rows that the kernel doesn't have yet. A fine line may
// make dozens of dabs on the same tile in one input event.
export function readOil(
  scratch: Scratch, layer: Layer, key: number, original: Float32Array | undefined, lo: number, hi: number,
) {
  const { cols } = layer, tile = layer.tiles.get(key)
  const a = scratch.tiles[(Math.floor(key / cols) % side) * side + (key % cols) % side]
  const revision = tile?.revision ?? blank
  const moved = a.ref?.deref() !== tile
  if (moved || a.revision !== revision || a.source !== original) {
    writeOil(a)
    if (moved) a.ref = tile && new WeakRef(tile)
    a.revision = revision
    a.source = original
    a.lo = a.hi = lo
    a.set = false
  }
  const read = (lo: number, hi: number) => {
    copy(a.cells, tile?.data, lo * 8, hi * 8)
    copy(a.oils, tile?.oil, lo * 4, hi * 4)
    copy(a.finishes, tile?.body, lo, hi)
    if (tile?.ground) copy(a.ground, tile.ground, lo * 6, hi * 6)
    copy(a.original, original, lo, hi)
    const body = tile?.body
    if (!body || a.set) return
    let bits = 0
    for (let q = lo; q < hi; q++) bits |= body[q]
    a.set = !!(bits & SET)
  }
  if (lo < a.lo) {
    read(lo, a.lo)
    a.lo = lo
  }
  if (hi > a.hi) {
    read(a.hi, hi)
    a.hi = hi
  }
  return a
}

function writeOil(a: OilSlot) {
  const tile = a.pending
  if (!tile) return
  a.pending = undefined
  const lo = a.top, hi = a.bottom
  copy(tile.data, a.cells, lo * 8, hi * 8)
  copy(tile.oil!, a.oils, lo * 4, hi * 4)
  if (tile.body) copy(tile.body, a.finishes, lo, hi)
  if (tile.ground) copy(tile.ground, a.ground, lo * 6, hi * 6)
  if (a.source) copy(a.source, a.original, lo, hi)
}

// Return the new paint to its tiles. A stroke does this once for each pen
// sample, and before any other code reads or changes a tile.
export function flushOil() {
  if (scratch) for (const a of scratch.tiles) writeOil(a)
}

// The kernel's low bits indicate contact and a retained coat. The upper
// bits count film pixels whose heights still need to pass through setHeight.
export function commitOil(a: OilSlot, tile: Tile, hit: number, coat: boolean, lo: number, hi: number) {
  tile.oil ??= new Float32Array(N * 4)
  tile.raised = true
  if (coat) {
    tile.body ??= new Uint16Array(N)
    if (hit & 2) tile.ground ??= new Float32Array(N * 6)
  }
  if (a.ref?.deref() !== tile) a.ref = new WeakRef(tile)
  a.revision = tile.revision
  a.top = a.pending ? Math.min(a.top, lo) : lo
  a.bottom = a.pending ? Math.max(a.bottom, hi) : hi
  a.pending = tile
  // Film contacts leave the host to move or uncover a wash. A set coat
  // needs the exact tile again if the next dab misses, see paintOil.
  const film = hit >> 2
  if (film || a.set) writeOil(a)
  if (film) a.revision = stale
}

// Film contacts change only the cells of a tile, never its oil or finish.
// Read those back once the host has moved the wash.
export function returnFilm(a: OilSlot, tile: Tile, lo: number, hi: number) {
  if (a.ref?.deref() !== tile) return
  copy(a.cells, tile.data, lo * 8, hi * 8)
  a.revision = tile.revision
  a.lo = lo
  a.hi = hi
}

type OilContact = {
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

// One call per dab. A preview, replay or another layer can use the same
// scratch space, so the brush's own changing state goes in and out each time.
// The tiles do stay in the kernel between dabs, with the stroke's record of
// original heights and any paint not yet written back. Trust a slot only while
// its tile, revision and original all match, as readOil checks, and call
// flushOil() before any other code reads or changes a tile.
export function paintOil(c: OilContact) {
  const { layer, brush, p, r, tx, ty, pressure, first, prior, charge, wake, localPickup } = c
  const { size, shape } = brush
  const blade = shape === 'knife'
  const load = brush.load * 0.01 * charge
  prepare(c.paper)
  const a = oilScratch()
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
  const wet: Parameters<typeof returnFilm>[] = []
  for (let y0 = top & ~63; y0 < bottom; y0 += SIDE) {
    const lo = Math.max(0, top - y0) * SIDE, hi = Math.min(SIDE, bottom - y0) * SIDE
    for (let x0 = left & ~63; x0 < right; x0 += SIDE) {
      const key = layer.key(x0, y0)
      const prev = layer.tiles.get(key)
      let original = c.original?.get(key)
      const slot = readOil(a, layer, key, original, lo, hi)
      const hit = engine.oilTile(
        slot.ptr, x0, y0, Math.max(left, x0), Math.max(top, y0), Math.min(right, x0 + SIDE), Math.min(bottom, y0 + SIDE),
        +!!prev?.ground, +!!(prev?.stain || prev?.intercoat || prev?.damp),
        +(c.singleColor && (!prev?.oil || !!c.bare?.has(key))),
      )
      // Only commit tiles where the hairs actually touched. This also
      // avoids creating undo copies, shadow work and GPU uploads on a miss.
      if (!hit) {
        // The kernel records the height of a set coat before it finds
        // that this dab can't rise above it. Forget that.
        if (slot.set) slot.revision = stale
        continue
      }
      const tile = layer.sculpt(key, left, top, right, bottom)
      if (!tile.oil) c.bare?.add(key)
      if (c.original) {
        if (!original || c.sharedOriginal?.get(key) === original) {
          original = original?.slice() ?? new Float32Array(N)
          c.original.set(key, original)
        }
        slot.source = original
      }
      commitOil(slot, tile, hit, !!c.original, lo, hi)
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
      if (hit >> 2) wet.push([slot, tile, lo, hi])
    }
  }
  if (wake.count) flushOil()
  wake.flush(layer)
  for (const contact of wet) returnFilm(...contact)
  if (brush.pickup === undefined) c.tufts.set(a.tufts)
  const picked = !!engine.brushPicked()
  if (localPickup && c.press) {
    if (picked) pickUpTap(c, a)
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
  return { deposited: engine.brushVolume(), bed: engine.brushBed(), picked }
}

// A stationary dab can pick up several colors. Map the footprint to
// the hairs on lift. The kernel shares one buffer for imprint and pickup.
function pickUpTap(tip: OilContact, a: Scratch) {
  const { tx, ty } = tip
  const imprint = a.imprint.slice()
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
function exchangePigment(c: OilContact, scratch: Scratch, load: number, footprint = 1) {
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
