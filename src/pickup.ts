import { clamp, hasBristles, papers, type Brush, type Paper, type Point } from './materials.ts'
import { N, SIDE, W, type Layer } from './paint.ts'
import { displace, setHeight, Wake } from './oil.ts'
import { engine, floats, prepare } from './kernel.ts'
import { commitOil, flushOil, oilScratch, oilShape, readOil } from './oil-tip.ts'

// Each bundle stores extensive amounts. Changing size or shape redistributes
// the same finite load over the new tip, without a refill from the palette.
const bundles = 52, stride = 7 // volume, three optical densities, metal, stiffness, roughness
export type OilLoad = number[]
export function pickupOnly(b: Brush) {
  return b.medium === 'oil' && b.contactVersion === 3 && hasBristles(b.shape) && b.load === 0
}
const bundleCapacity = (b: Brush) => (1.3 + .012 * b.thickness) * b.size * b.size / bundles

// The inspector reads the same color and amount across the hairs that the
// next mark will use. The primary swatch isn't part of an unloaded brush.
export function loadProfile(b: Brush, load?: OilLoad) {
  const capacity = bundleCapacity(b)
  return Array.from({ length: bundles }, (_, k) => {
    const j = k * stride, v = load?.[j] ?? 0
    const light = (c: number) => Math.round(255 * Math.exp(-load![j+c] / v))
    return {
      amount: clamp(v / capacity),
      metal: v ? clamp(load![j+4] / v) : 0,
      color: v ? `rgb(${light(1)}, ${light(2)}, ${light(3)})` : 'transparent',
    }
  })
}
export function validOilLoad(a: OilLoad) {
  if (!Array.isArray(a) || a.length !== bundles * stride) return false
  for (let j = 0; j < a.length; j += stride) {
    const v = a[j]
    if (!Number.isFinite(v) || v < 0 || v > 6000) return false
    for (let k = 1; k < stride; k++) {
      const max = k === 4 ? 1.001 : k < 4 ? 8 : 128
      if (!Number.isFinite(a[j+k]) || a[j+k] < 0 || a[j+k] > v * max + 1e-9) return false
    }
  }
  return true
}

export class PickupTip {
  private bank: Float64Array
  private bed = new Map<number, Float32Array>()
  private wake = new Wake()
  private brush: Brush
  private paper: Paper

  constructor(brush: Brush, paper: Paper, load?: OilLoad) {
    this.brush = brush
    this.paper = paper
    this.bank = load ? new Float64Array(load) : new Float64Array(bundles * stride)
  }

  save(): OilLoad | undefined {
    if (this.bank.some((v, i) => i % stride === 0 && v > 1e-8)) return Array.from(this.bank)
  }

  preview() {
    const copy = new PickupTip(this.brush, this.paper)
    copy.bank.set(this.bank)
    for (const [k, field] of this.bed) copy.bed.set(k, field.slice())
    return copy
  }

  touch(layer: Layer, p: Point, r: number, tx: number, ty: number, distance: number,
        tip: Float32Array, hairs: Float32Array, profile: Float32Array) {
    const { brush, bank, paper, wake } = this
    const { shape, size } = brush
    const margin = r * (shape === 'fan' ? 1.55 : 1.18)
    const left = Math.max(0, Math.floor(p.x - margin)), top = Math.max(0, Math.floor(p.y - margin))
    const right = Math.min(layer.width, Math.ceil(p.x + margin)), bottom = Math.min(layer.height, Math.ceil(p.y + margin))
    if (left >= right || top >= bottom) return

    // Reserve space for at most one eight-byte PickupHit per pixel.
    // Like ordinary bristles, this can safely interrupt an in-flight wash.
    prepare(paper)
    const a = oilScratch((right - left) * (bottom - top) * 8)
    const held = new Float64Array(floats.buffer, engine.pickupBuffer(0), bank.length)
    const release = new Float64Array(floats.buffer, engine.pickupBuffer(1), bundles)
    const bed = new Float32Array(floats.buffer, engine.pickupBuffer(2), N * 2)
    a.hairs.set(hairs)
    a.tip.set(tip)
    a.profile.set(profile)
    held.set(bank)
    const releaseRate = 1.18 - .25 * (brush.stiffness ?? 72) / 100
    for (let k = 0; k < bundles; k++)
      release[k] = 1 - Math.exp(-distance * releaseRate * (.45 + hairs[k]) / (size * 1.2))
    const grain = .55 + .3 * (brush.texture ?? 24) / 100
    const strength = ((brush.pickup ?? 24) / 100) ** .25
    engine.startPickup(oilShape(shape), p.x, p.y, tx, ty, r, p.pressure, size,
      papers[paper].tooth, grain, bundleCapacity(brush), strength)

    // First measure contact across the whole footprint. The second pass
    // spends the available paint once, divided between all touched tiles.
    let ptr = a.contacts
    const spans = []
    for (let y = top & ~63; y < bottom; y += SIDE) {
      const y0 = Math.max(top, y), y1 = Math.min(bottom, y + SIDE)
      for (let x = left & ~63; x < right; x += SIDE) {
        const n = engine.measurePickup(ptr, Math.max(left, x), y0, Math.min(right, x + SIDE), y1)
        if (!n) continue
        spans.push({ key: layer.key(x, y), ptr, n, lo: (y0 - y) * SIDE, hi: (y1 - y) * SIDE })
        ptr += n * 8
      }
    }
    engine.spreadPickup()
    for (const { key, ptr, n, lo, hi } of spans) {
      const prev = layer.tiles.get(key), field = this.bed.get(key)
      const slot = readOil(a, layer, key, undefined, lo, hi)
      if (field) bed.set(field)
      else bed.fill(0)
      const hit = engine.exchangePickup(slot.ptr, ptr, n, +!!prev?.ground, +!!(prev?.stain || prev?.intercoat))
      if (!hit) continue
      if (field) field.set(bed)
      else this.bed.set(key, bed.slice())
      const tile = layer.sculpt(key, left, top, right, bottom)
      commitOil(slot, tile, hit, true, lo, hi)
      // Only film contacts leave the kernel. The ordinary mixed media
      // code displaces mobile water and seals or exposes trapped pigment.
      for (let k = 0; k < (hit >> 2) * 4; k += 4) {
        const q = a.film[k], i = q * 8, push = a.film[k + 2]
        if (push && tile.data[i + W] > 0) {
          const x = tile.x + (q & 63), y = tile.y + (q >> 6)
          const side = a.film[k + 3] * r * .6
          wake.push(tile.data, i, clamp(x - ty * side, 0, layer.width - 1),
            clamp(y + tx * side, 0, layer.height - 1), push)
          displace(tile, i, push)
        }
        setHeight(tile, i, a.film[k + 1])
      }
    }
    engine.finishPickup()
    bank.set(held)
    if (wake.count) flushOil()
    wake.flush(layer)
  }
}
