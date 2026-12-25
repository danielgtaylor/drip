import { oilCacheWidth, paintOil, type OilBatch } from './oil-tip.ts'
import { bristleTip, liftTufts, spread, stainTufts, tuftCount } from './bristles.ts'
import { WashTip, washBands } from './wash-tip.ts'
import { Impasto } from './impasto.ts'
import { PickupTip, pickupOnly, type OilLoad } from './pickup.ts'
import { OilDrag } from './drag.ts'
import { setHeight, groundIndex, loadBands, movable, SET, setPixel, uncover, Wake } from './oil.ts'
import { smudge } from './smudge.ts'
import { B, BOUND, G, Layer, M, MASK, METAL, OIL, R, SIDE, W, filmMargins, offset } from './paint.ts'
import {
  clamp,
  defaultBrush,
  fibers,
  hasBristles,
  index,
  noise,
  papers,
  pasteRelief,
  pigment,
  pools,
  randomSource,
  texture,
  wetDrag,
} from './materials.ts'
import type { Brush, PaintTool, Paper, Point, RGB, Residue } from './materials.ts'

export const riggerWidth = (pressure: number) => .035 + .965 * pressure ** 1.45

export class Smoother {
  last?: Point
  private input?: Point
  pull(p: Point, amount: number) {
    const prev = this.input
    this.input = p
    if (!prev || !this.last || !amount) return (this.last = p)
    const { x, y } = this.last
    // Integrate a low-pass filter along the actual pen path. Its lag is in
    // canvas pixels and is independent of the tablet's sampling frequency.
    const travel = Math.hypot(p.x - prev.x, p.y - prev.y)
    const length = amount * 0.62
    if (!travel) return (this.last = { ...p, x, y })
    const decay = Math.exp(-travel / length)
    const lag = (length / travel) * (1 - decay)
    // Leave pressure and tilt instantaneous, including the final taper.
    return (this.last = {
      ...p,
      x: p.x + (x - prev.x) * decay - (p.x - prev.x) * lag,
      y: p.y + (y - prev.y) * decay - (p.y - prev.y) * lag,
    })
  }
}

function oilAt(layer: Layer, x: number, y: number): Residue | undefined {
  const tile = layer.at(x, y)
  const i = offset(x, y)
  if (!tile?.oil || tile.data[i + OIL] <= 0.025 || (tile.body?.[i >> 3] ?? 0) & SET) return
  const j = i >> 1
  return [tile.oil[j], tile.oil[j + 1], tile.oil[j + 2], tile.oil[j + 3]]
}

// Spacing is measured along the path, independent of event batching. Each
// brush has a repeatable bundle of bristles that bends with the stroke.
export class Stroke {
  layer: Layer
  brush: Brush
  tool: PaintTool
  paper: Paper
  ink: RGB
  private carried?: Residue
  private washTip?: WashTip
  get residue() {
    return this.washTip?.touched ? liftTufts(this.washTip.tip, washBands) : this.carried
  }
  set residue(value: Residue | undefined) {
    this.carried = value
  }
  private metal: number
  private refill?: [number, number, number, number]
  private firstOil?: { bed?: Residue; tufts: Float32Array }
  private capacity = 0
  private remainingPaint = 1
  private paste?: Float32Array
  private pasteX = 0
  private pasteY = 0
  private wake = new Wake()
  private sculpt?: Impasto
  private pickupTip?: PickupTip
  get oilLoad() {
    return this.pickupTip?.save()
  }
  private drag?: OilDrag
  private original?: Map<number, Float32Array>
  private sharedOriginal?: Map<number, Float32Array>
  private bare?: Set<number>
  private bands?: Float32Array
  private tip?: Float32Array
  private splay = 0
  private hairs = new Float32Array(512)
  private last?: Point
  private lastContact?: Point
  private peak = 0
  private traction = 0
  private bed = 0
  private curve = 0
  private profile = new Float32Array(1025)
  // Each tuft keeps its own tint while crossing previously laid oil.
  private tufts = new Float32Array(512 * 4)
  private localPickup = false
  private singleColor = false
  private pending = false
  private remaining = 0
  private tx = 1
  private ty = 0
  private distance = 0

  constructor(layer: Layer, brush: Brush, tool: PaintTool, paper: Paper, seed: number, residue?: Residue, oilLoad?: OilLoad) {
    this.layer = layer
    this.brush = brush
    this.tool = tool
    this.traction = wetDrag(brush) * 0.0077
    this.paper = paper
    this.ink = pigment(brush.color)
    this.metal = brush.metallic ? (brush.flakes ?? 100) / 100 : 0
    if (brush.dirty && brush.medium === 'watercolor' && tool === 'paint') {
      this.refill = [...this.ink, this.metal]
      if (brush.contactVersion === 3) this.washTip = new WashTip(this.refill, residue)
    }
    const knife = brush.shape === 'knife' && brush.stiffness !== undefined
    if (tool === 'paint' && brush.pickupOnly && pickupOnly(brush))
      this.pickupTip = new PickupTip(brush, paper, oilLoad)
    this.localPickup = !this.pickupTip && brush.contactVersion === 3 && brush.medium === 'oil' && tool === 'paint' &&
      (hasBristles(brush.shape) || knife) && brush.pickup !== undefined
    if (brush.dirty && residue && !this.localPickup) {
      if (residue[3] !== undefined) this.metal += (residue[3] - this.metal) * 0.48
      this.ink = this.ink.map((v, i) => v * 0.52 + residue[i] * 0.48) as RGB
    }
    if (brush.medium === 'oil' && tool === 'paint') {
      if (knife || brush.shape === 'tube' || brush.shape === 'spray' || brush.shape === 'stipple') {
        const stain = this.localPickup && brush.dirty ? residue : undefined
        this.sculpt = new Impasto(layer, brush, seed, [...this.ink, this.metal], paper, stain)
        return
      }
      if ((brush.bristles !== undefined || this.pickupTip) && hasBristles(brush.shape))
        this.tip = bristleTip(brush.size, brush.bristles ?? defaultBrush.bristles!, seed, brush.shape === 'round')
      if (brush.stiffness !== undefined) this.original = new Map()
      if (brush.smear && this.original) this.bare = new Set()
    }
    if (tool === 'smudge' && brush.medium === 'oil' && brush.shape === 'knife' && brush.scrape)
      this.original = new Map()
    if (tool === 'lift' || (brush.power !== undefined &&
        (tool === 'erase' || (tool === 'dry' && brush.medium === 'watercolor'))))
      this.original = new Map()
    const rand = randomSource(seed)
    let clump = 0
    for (let i = 0; i < this.hairs.length; i++) {
      if (i % 19 === 0) clump = rand()
      this.hairs[i] = rand() * 0.65 + 0.35 * clump
      this.tufts.set(this.ink, i * 4)
      this.tufts[i * 4 + 3] = this.metal
    }
    if (brush.medium === 'oil' && tool === 'paint') {
      if (brush.split && !this.pickupTip) {
        this.bands = loadBands(brush, [...this.ink, this.metal], tuftCount(brush), seed % 127)
        this.tufts.set(this.bands)
      }
      // Stain the working hairs, leaving the fresh supply (including a
      // split load) intact so it returns as the stroke runs out of pickup.
      this.singleColor = this.localPickup && !this.bands
      if (this.localPickup && brush.dirty && residue) {
        stainTufts(this.tufts, tuftCount(brush), residue)
        // Repeated strokes with the same colour can still have a clean
        // load. A single differently stained hair needs the full blend.
        const fresh = [...this.ink, Math.fround(this.metal)]
        this.singleColor &&= this.tufts.every((v, i) => v === fresh[i % 4])
      }
      if (brush.texture) {
        this.paste = pasteRelief()
        this.pasteX = seed & 511
        this.pasteY = (seed >> 9) & 511
      }
      if (brush.limited)
        this.capacity = brush.size ** 2 * (0.27 + brush.thickness * 0.0435) * (brush.load / 100) ** 2 * 3.65
      // Precompute a transverse section of the loaded tip. The bundles
      // have unequal widths and rounded crowns with valleys between them.
      const pitch = 1024 / clamp(brush.size / (brush.shape === 'dry' ? 4.4 : 7.4), 4, 54)
      let start = -pitch * rand()
      while (start < 1024) {
        const width = pitch * (0.36 + 1.24 * rand())
        const rise = 0.13 + rand() * 0.54
        const notch = 0.2 * rand()
        const apex = 0.26 + 0.48 * rand()
        const slope = 0.2 + rand() * 1.8
        for (let i = Math.max(0, Math.ceil(start)); i < start + width && i <= 1024; i++) {
          const u = (i - start) / width
          const v = u < apex ? u / apex : (1 - u) / (1 - apex)
          const crown = (v * (2 - v)) ** slope
          this.profile[i] = 0.77 + (rise + notch) * crown - notch
        }
        start += width
      }
    }
  }

  preview(): Stroke {
    // The tuft colors and dirty pigment can change on each contact. The
    // bristle layout, brush settings and previous points are immutable.
    const layer = this.layer.preview()
    return Object.assign(Object.create(Stroke.prototype), this, {
      layer,
      sculpt: this.sculpt?.preview(layer),
      pickupTip: this.pickupTip?.preview(),
      original: this.original && new Map(this.original),
      sharedOriginal: this.original,
      bare: this.bare && new Set(this.bare),
      ink: [...this.ink],
      tufts: this.tufts.slice(),
      washTip: this.washTip?.preview(),
      wake: new Wake(),
    })
  }

  to(p: Point) {
    if (this.sculpt) return this.sculpt.to(p)
    const a = this.last
    this.last = p
    if (!a) {
      // A bristled oil round is a dot only if it lifts without travelling.
      // Wait for the tangent, just as for a chisel, before touching the bed.
      const shape = this.brush.shape
      this.pending = this.tool === 'paint' && shape !== 'wash' && shape !== 'rigger' &&
        (shape !== 'round' || (this.localPickup && !!this.tip))
      if (!this.pending) this.dab(p, true)
      this.peak = p.pressure
      this.remaining = this.spacing(p)
      return
    }
    const dx = p.x - a.x,
      dy = p.y - a.y,
      len = Math.hypot(dx, dy)
    if (len < 0.0001) {
      if (this.pending && this.brush.shape === 'round') {
        // A tap uses the peak, even if the trackpad unloads before mouseup.
        // A drag starts at the pressure actually held when the hand moves.
        this.peak = Math.max(this.peak, p.pressure)
        return
      }
      // A squeeze adds only the newly pressed footprint. Releasing the
      // pen never sucks up the previous mark or stamps a second dot.
      if (this.pending && a.pressure > p.pressure) this.last = a
      if (p.pressure > this.peak + 0.015 && this.tool !== 'smudge') {
        if (!this.pending) {
          // Once the hairs have a direction, widen the same contact.
          // A fresh press here would stamp a disk across the strands.
          const { shape } = this.brush
          const widen = this.localPickup && this.tip && (shape === 'round' || shape === 'flat')
          this.dab(p, !widen, this.peak)
        }
        this.peak = p.pressure
        this.remaining = this.spacing(p)
      }
      return
    }
    this.peak = p.pressure
    if (this.pending) {
      this.tx = dx / len
      this.ty = dy / len
      this.pending = false
      if (this.brush.shape === 'round') {
        // Lay the first strands across the direction of travel. Spacing
        // follows the force held now, even if the hand started lighter.
        this.dab(a, false)
        this.remaining = this.spacing(a)
      } else this.dab(a, true)
    }
    // Large smudges touch a deeper footprint than loaded bristles. Once
    // wider than the rolling cache, copying just the covered rows is cheaper.
    const smudging = this.tool === 'smudge' && this.brush.size <= oilCacheWidth
    const batch = (this.localPickup || smudging) && this.brush.size >= 80 && this.remaining <= len
      ? { cols: this.layer.cols } : undefined
    for (; this.remaining <= len;) {
      const t = this.remaining / len
      const q = { x: a.x + dx * t, y: a.y + dy * t, pressure: a.pressure + (p.pressure - a.pressure) * t }
      const bend = this.distance === 0 ? 1 : Math.min(0.55, 0.24 + 12 / this.brush.size)
      const oldTx = this.tx,
        oldTy = this.ty
      this.tx += (dx / len - this.tx) * bend
      this.ty += (dy / len - this.ty) * bend
      const mag = Math.hypot(this.tx, this.ty)
      if (mag < 0.1) {
        this.tx = dx / len
        this.ty = dy / len
      } else {
        this.tx /= mag
        this.ty /= mag
      }
      const step = this.spacing(q)
      const turn = this.distance === 0 ? 0 : (this.ty * oldTx - this.tx * oldTy) / step
      this.curve += (turn - this.curve) * 0.63
      this.dab(q, false, 0, batch)
      this.remaining += step
      this.distance += step
    }
    this.remaining -= len
  }

  finish() {
    if (this.sculpt) {
      this.sculpt.finish()
      this.residue = this.sculpt.residue
      return
    }
    if (this.pending && this.last)
      this.dab(this.brush.shape === 'round' ? { ...this.last, pressure: this.peak } : this.last, true)
    if (this.localPickup && this.brush.dirty && this.last)
      this.residue = liftTufts(this.tufts, tuftCount(this.brush))
    if (this.tool === 'smudge' && this.last && this.lastContact) this.dab(this.last, false)
    this.pending = false
  }

  private footprint(pressure: number) {
    // The tuft keeps its spread briefly as individual hairs lift away.
    if (this.tip) return Math.max(this.splay, spread(pressure))
    // A lightly lifted tuft can come down to just a few hairs. Reduce
    // spacing with its width so a tapered stroke remains continuous.
    if (this.tool === 'paint' && this.brush.medium === 'oil' && this.brush.pickup !== undefined)
      return Math.min(0.2 + 0.8 * pressure, 1.38 * pressure)
    if (this.tool === 'paint' && this.brush.shape === 'rigger') return riggerWidth(pressure)
    return 0.2 + 0.8 * pressure
  }

  radius(pressure: number) {
    const width = this.brush.size * .5 * this.footprint(pressure)
    if (this.tool === 'paint' && this.brush.shape === 'rigger') return Math.max(.5, width + .18)
    return Math.max(1.05, width)
  }

  private spacing(p: Point) {
    return Math.max(
      this.brush.shape === 'rigger' ? .32 : .45,
      this.brush.size *
        this.footprint(p.pressure) *
        (this.tool === 'paint'
          ? this.brush.medium === 'oil'
            ? 0.066
            : 0.105
          : this.tool === 'smudge'
            ? 0.105
            : 0.16),
    )
  }

  contact?: (p: Point, first: boolean, prior: number) => void
  // Moving and widening contacts share the stroke's tangent and spacing
  // on both backends. A stationary tap stays on the CPU.
  movingOil?: (p: Point, prior?: number) => void
  private dab(p: Point, first: boolean, prior = 0, batch?: OilBatch) {
    if (this.contact) return this.contact(p, first, prior)
    if (!first && this.movingOil) return this.movingOil(p, prior)
    const { layer, brush, tool } = this
    const oil = brush.medium === 'oil'
    const shape = tool === 'paint' || tool === 'smudge' ? brush.shape : 'round'
    const pressure = clamp(p.pressure)
    const previous = prior ? this.radius(prior) : 0
    if (this.tip) this.splay = Math.max(this.splay * 0.965, spread(pressure))
    const r = this.tip ? Math.max(1.05, brush.size * .5 * this.splay) : this.radius(pressure)
    if (this.pickupTip) {
      const distance = !this.lastContact ? brush.size * .11 * pressure :
        Math.hypot(p.x - this.lastContact.x, p.y - this.lastContact.y)
      this.pickupTip.touch(layer, p, r, this.tx, this.ty, distance, this.tip!, this.hairs, this.profile)
      this.lastContact = p
      return
    }
    const expansion = previous ? (r / previous) ** 2 : 0
    const scrape = tool === 'smudge' && brush.shape === 'knife' && !!this.original
    // Pull the wet bed before laying down fresh paint. Skip the footprint
    // already touched by this stroke so it doesn't comb its own deposit.
    if (tool === 'paint' && oil && this.original && brush.smear) {
      if (!first && !prior && this.traction && this.lastContact) {
        const pull = this.traction
        this.drag ??= new OilDrag()
        this.drag.drag(
          layer,
          p,
          this.lastContact,
          r,
          pull,
          brush,
          this.hairs,
          this.distance,
          batch,
          this.original,
          this.bare,
          this.tip,
        )
      }
      this.lastContact = p
    }
    if (tool === 'smudge' && !scrape) {
      if (this.lastContact) {
        if (Math.hypot(p.x - this.lastContact.x, p.y - this.lastContact.y) < 0.75) return
        const strength = (brush.strength ?? 72) / 100
        const pullOil = brush.target !== 'wash'
        const pullWash = brush.target !== 'oil'
        const ripple = pullOil && oil && brush.smear === 'ripple'
        const comb = pullOil && !!brush.smear && !ripple
        const wet = !comb || (this.drag ??= new OilDrag()).drag(
          layer, p, this.lastContact, r, strength, brush, this.hairs, this.distance, batch,
        )
        if ((!comb && pullOil) || (pullWash && wet))
          smudge(
            layer, p, this.lastContact, r, strength,
            ripple && shape === 'knife' ? 'round' : shape, this.hairs,
            comb || !pullOil, ripple, !pullWash,
          )
      }
      this.lastContact = p
      return
    }
    if (oil && tool === 'paint') {
      const press = first && !this.distance && shape === 'round' &&
        !!this.tip && !!this.original && brush.contactVersion !== undefined
      const charge = press ? 1 : this.remainingPaint
      const old = press && this.firstOil ? this.firstOil.bed :
        brush.dirty && !this.localPickup ? oilAt(layer, p.x, p.y) : undefined
      // Older brush recordings can still expand a press in multiple dabs.
      if (press && !this.localPickup) {
        if (this.firstOil) this.tufts.set(this.firstOil.tufts)
        else this.firstOil = { bed: old, tufts: this.tufts.slice() }
      }
      if (old && !(press && prior)) {
        for (let k = 0; k < 3; k++) this.ink[k] += 0.1 * (old[k] - this.ink[k])
        this.metal += 0.1 * ((old[3] ?? 0) - this.metal)
      }
      const { deposited, bed, picked } = paintOil({
        layer, brush, batch, paper: this.paper, p, first, press, pressure, prior, expansion, r,
        tx: this.tx, ty: this.ty, curve: this.curve, distance: this.distance, charge, bed: this.bed,
        ink: this.ink, metal: this.metal, hairs: this.hairs, profile: this.profile, tip: this.tip,
        tufts: this.tufts, localPickup: this.localPickup, bands: this.bands, singleColor: this.singleColor,
        paste: this.paste, pasteX: this.pasteX, pasteY: this.pasteY,
        original: this.original, sharedOriginal: this.sharedOriginal, bare: this.bare, wake: this.wake,
      })
      if (picked) this.singleColor = false
      if (this.capacity) this.remainingPaint = Math.max(0, this.remainingPaint - deposited / this.capacity)
      if (bed >= 0) this.bed += (bed - this.bed) * 0.58
      if (brush.dirty && !this.localPickup)
        this.residue = old ?? oilAt(layer, p.x, p.y) ?? [...this.ink, this.metal]
      return
    }
    const relief = texture(this.paper),
      tooth = papers[this.paper].tooth
    const water = brush.water * 0.01,
      load = brush.load * 0.01
    const granulation =
      (brush.granulation ?? defaultBrush.granulation!) * 0.01 * Math.min(1, 0.35 + tooth * 0.7)
    const density = (brush.grainDensity ?? defaultBrush.grainDensity!) * 0.01
    const margin = r * (shape === 'flat' || shape === 'knife' ? 1.28 : shape === 'fan' ? 1.46 : 1.14) + 1
    const left = Math.max(0, Math.floor(p.x - margin)),
      right = Math.min(layer.width, Math.ceil(p.x + margin))
    const top = Math.max(0, Math.floor(p.y - margin)),
      bottom = Math.min(layer.height, Math.ceil(p.y + margin))
    const count = clamp(brush.size * (shape === 'dry' ? 0.64 : 1.24), 6, 253)
    const liner = shape === 'rigger'
    const irregular = liner || tool === 'mask' ? 0 : Math.min(0.24, 0.8 / r + (oil ? (shape === 'knife' ? 0.116 : 0.086) : 0.083))
    const sparse = shape === 'dry' || shape === 'fan'
    const penetration = 0.57 * pressure + 0.34 * water + 0.065 - 0.19 * tooth
    const softness = Math.max(1 / r, shape === 'wash' ? 0.67 : shape === 'round' ? 0.56 - 0.41 * water : 0.22)
    const blade = shape === 'knife',
      broad = blade || shape === 'flat'
    let contactArea = 0,
      pickupArea = 0
    const lanes = this.washTip
    const washPickup = lanes?.samples ?? (this.refill && [0, 0, 0, 0])
    for (let ty = top & ~63; ty < bottom; ty += SIDE)
      for (let tx = left & ~63; tx < right; tx += SIDE) {
        const key = layer.key(tx, ty)
        const setting = tool === 'dry' && oil && !!brush.smear
        if ((tool === 'blow' || (tool === 'dry' && !setting)) && !layer.active.has(key)) continue
        if ((tool === 'erase' || tool === 'lift' || setting) && !layer.tiles.has(key)) continue
        // A wash over impasto changes the film but leaves the underlying
        // relief and its shadow on surrounding tiles undisturbed.
        const tile =
          tool === 'erase' || scrape
            ? layer.touch(key)
            : layer.touch(key, 'film', filmMargins(left - tx, top - ty, right - tx, bottom - ty))
        const a = tile.data
        let original = this.original?.get(key)
        if (original && this.sharedOriginal?.get(key) === original) {
          // As with preview tiles, only copy the part of an ongoing
          // stroke that this pending batch actually revisits.
          original = original.slice()
          this.original!.set(key, original)
        }
        if (this.original && !original) {
          original = new Float32Array(SIDE * SIDE)
          this.original.set(key, original)
        }
        if (!oil && tool === 'paint' && granulation > 0) tile.traps ??= new Uint8Array(SIDE * SIDE)
        if (tool === 'blow') tile.wind ??= new Float32Array(SIDE * SIDE * 2)
        let wetted = false
        const maxX = Math.min(right, tx + SIDE),
          maxY = Math.min(bottom, ty + SIDE)
        for (let y = Math.max(top, ty); y < maxY; y++)
          for (let x = Math.max(left, tx); x < maxX; x++) {
            const dx = (x + 0.5 - p.x) / r,
              dy = (y + 0.5 - p.y) / r
            const along = dx * this.tx + dy * this.ty
            const cross = dy * this.tx - dx * this.ty
            const h = index(x, y),
              toothHeight = relief[h] * tooth,
              i = offset(x, y)
            let d = dx * dx + dy * dy
            switch (shape) {
              case 'flat':
                d = Math.max(cross * cross, along * along * 5.5)
                break
              case 'knife':
                d = Math.max(cross * cross, (along + cross * 0.28) ** 2 * 10)
                break
              case 'filbert':
                d = cross * cross + along * along * 3.2
                break
              case 'fan':
                d = cross * cross * 0.72 + (along + cross * cross * 0.36) ** 2 * 6.5
                break
              case 'dry':
                d = cross * cross + along * along * 2
                break
            }
            d += irregular * (toothHeight * 0.58 + pools[h] * 0.74)
            if (a[i + BOUND] < 0) continue
            // For a single hair, integrate coverage over a pixel-wide ramp.
            // The old contact needs its own radius during a stationary squeeze.
            const distance = liner ? Math.sqrt(d) * r : 0
            if (liner ? distance >= r + .5 : d >= 1) continue
            if (tool === 'mask') {
              tile.masked = true
              a[i + W] = 0
              a[i + BOUND] = MASK
              if (tile.damp) tile.damp[i >> 3] = 0
              continue
            }
            if (tool !== 'paint') {
              let strength = clamp((1 - d) * 3) * pressure * ((brush.power ?? 100) / 100)
              if (original && (tool === 'erase' || tool === 'dry')) {
                // Count the strongest contact once. A wide, slow pass at 25%
                // should not turn into a full erase as adjacent dabs overlap.
                const q = i >> 3
                const last = original[q]
                if (strength <= last) continue
                original[q] = strength
                strength = (strength - last) / (1 - last)
              }
              if (scrape) {
                // One pass can take off the top skin, but cannot cut twice
                // into the newly exposed layer as adjacent dabs overlap.
                const q = i >> 3
                if (original![q]) continue
                const mobile = movable(tile, i)
                if (!mobile) continue
                const cut = clamp((strength * (brush.strength ?? 72)) / 65)
                if (cut > 0 && mobile * (1 - cut) < 0.0001) {
                  original![q] = 1
                  uncover(tile, i)
                } else setHeight(tile, i, a[i + OIL] - mobile * cut)
              } else if (tool === 'lift') {
                // Absorb the mobile suspension first. Count the strongest
                // contact once per pass regardless of the dab spacing.
                const q = i >> 3
                const press = pressure * ((brush.strength ?? 72) / 100) * clamp(1 - d) ** 0.72
                const prior = original![q]
                if (press <= prior) continue
                original![q] = press
                const blot = (press - prior) / Math.max(1e-6, 1 - prior)
                const mass = a[i + M], fixed = a[i + BOUND]
                const wet = clamp(a[i + W] * 1.2 + (tile.damp?.[q] ?? 0))
                const pores = (tile.traps?.[q] ?? 0) / 255
                const release = a[i + OIL] > 0.025 ? 0.85 : (0.51 + 0.32 * wet) * (1 - 0.76 * pores)
                const bound = fixed * (1 - press * release) / (1 - prior * release)
                if (mass > 0) {
                  const keep = (bound + (mass - fixed) * (1 - blot)) / mass
                  for (let k = M; k <= METAL; k++) a[i + k] *= keep
                  a[i + BOUND] = Math.min(bound, a[i + M])
                }
                a[i + W] *= 1 - blot
                if (tile.damp) tile.damp[q] *= 1 - 0.34 * blot
              } else if (tool === 'erase') {
                const remain = 1 - strength
                if (tile.ground) {
                  tile.ground[groundIndex(i)] *= remain
                  if (!remain) tile.ground[groundIndex(i) + 5] = 0
                }
                if (!remain && tile.body) tile.body[i >> 3] = 0
                if (tile.damp) tile.damp[i >> 3] *= remain
                const j = (i >> 3) * 5
                if (tile.stain) for (let k = 0; k < 5; k++) tile.stain[j + k] *= remain
                if (tile.intercoat) for (let k = 0; k < 5; k++) tile.intercoat[j + k] *= remain
                for (let k = 0; k < OIL; k++) a[i + k] *= remain
                setHeight(tile, i, a[i + OIL] * remain)
              } else if (tool === 'dry') {
                if (setting) setPixel(tile, i)
                else layer.setStain(tile, i, strength)
              } else if (tool === 'blow') {
                const z = i >> 2
                // A tap blows radially, a dragged nozzle follows the tangent.
                tile.wind![z] = strength * (first ? dx * 1.65 : this.tx * 0.76)
                tile.wind![z + 1] = strength * (first ? dy * 1.65 : this.ty * 0.76)
              } else {
                // Feather the clean water across the contact. Hollows
                // in the paper take more water than nearby peaks.
                const previous = prior ? clamp(1 - (d * expansion) ** 2) * prior : 0
                const contact = Math.max(0, (1 - d * d) * pressure - previous)
                const drop =
                  contact * (first ? 1.56 : 0.55) * (0.5 + water) * (1 + 0.12 * pools[h] - 0.16 * toothHeight)
                // A recent wash lifts more readily than a dry stain.
                // Once the tip is riding on water, overlapping dabs
                // disturb fewer of the grains left deep in the paper.
                const damp = a[i + OIL] > 0.025 ? 0 : (tile.damp?.[i >> 3] ?? 0)
                const trapped = (tile.traps?.[i >> 3] ?? 0) / 255
                const lift = (0.22 * contact + (0.74 * damp * drop) / (drop + 0.21)) * (1 - 0.74 * trapped)
                a[i + BOUND] *= 1 - lift / (1 + 1.5 * a[i + W])
                a[i + W] = Math.min(9, a[i + W] + drop)
                wetted = true
              }
              continue
            }

            const s = clamp(cross * (shape === 'fan' ? 0.42 : 0.5) + 0.5)
            const flex = 0.09 * pools[h]
            const hairPos = clamp((s * count + 0.17 * along + flex + 0.25) * 1.98, 0, 510.99)
            const j = hairPos | 0
            const hair = this.hairs[j] + (this.hairs[j + 1] - this.hairs[j]) * (hairPos - j)
            const valley =
              -toothHeight * 0.42 -
              fibers[h] * 0.14 -
              noise[h] * 0.105 +
              fibers[index(x + 39, y + 23)] * 0.11 -
              pools[h] * 0.13
            let bristle = blade ? 0.9 : 0.46 + hair
            if (sparse) {
              if (shape === 'dry' && a[i + OIL] <= 0.025) {
                // A lightly skimming tuft catches exposed fibers first.
                // Pressing down or adding water reaches into the hollows
                // that catch granulating pigment in the wash below.
                const crest = -valley + tooth * (0.18 * fibers[h] + 0.09 * pools[h])
                const contact = penetration + crest + 0.91 * (hair - 0.5) + 0.34 * clamp(a[i + W]) - 0.11 * d
                bristle = clamp(contact * 2.8) * (0.2 + hair)
              } else bristle = clamp((hair - (shape === 'fan' ? 0.39 : 0.44) + toothHeight * 0.11) * 3)
            }
            if (bristle <= 0) continue
            const edge = liner ? clamp(r + .5 - distance) : clamp((1 - d) / softness)
            const lastEdge = !prior ? 0 : liner ? clamp(previous + .5 - distance) : clamp((1 - d * expansion) / softness)
            const pressed = (0.22 + 0.78 * prior) * lastEdge
            const strength = Math.max(0, (0.22 + 0.78 * pressure) * edge - pressed)
            const wash = shape === 'wash'
            // Particle clusters collect in low fibers. Density changes
            // how many clusters form, strength changes their retention.
            const saturated = clamp(a[i + W] * 0.52)
            const site = clamp((valley + 0.58 * density - 0.38) * 1.92)
            const trap = granulation * (1 - 0.32 * saturated) * site * (0.6 + 0.4 * site)
            if (tile.traps) tile.traps[i >> 3] = Math.round(trap * 255)
            const mottling = 1 + trap * 0.48 - granulation * density * 0.17
            const mix = sparse ? bristle : 1 + (bristle - 1) * (first ? 0.18 : 0.85 - 0.48 * water)
            const amount =
              strength * mix * (first ? 0.79 : 0.138) * (shape === 'flat' || shape === 'fan' ? 1.8 : 1)
            if (washPickup && (first || along > 0)) {
              // Weight the leading hairs. The middle of the tip is
              // usually still on the previous dab of its own stroke.
              const contact = amount * (first ? 1 : along * along)
              const band = lanes ? Math.min(washBands - 1, Math.floor(s * washBands)) * 6 : 0
              if (lanes) washPickup[band + 4] += contact
              else contactArea += contact
              const mass = a[i + M]
              if (mass > 0.0001) {
                const fixed = a[i + BOUND]
                const loose = Math.max(0, mass - fixed) * clamp(a[i + W] * 2)
                const lift = water * (0.035 + 0.26 * (tile.damp?.[i >> 3] ?? 0))
                const take = contact * clamp((loose + lift * fixed) * 1.65)
                if (lanes) washPickup[band + 5] += take
                else pickupArea += take
                const fraction = take / mass
                for (let k = 0; k < 4; k++) washPickup[band + k] += a[i + R + k] * fraction
              }
            }
            // A loaded round or flat tip makes liquid contact almost to
            // its perimeter. The paper determines where the rim sets.
            const contact =
              shape === 'round' || broad ? water * Math.min(2, 1 / Math.max(edge, 0.001) - 1) : 0
            // Expand the old meniscus too. Subtract its edge bonus
            // before depositing, otherwise a squeeze leaves concentric rings.
            const correction = pressed && shape === 'round'
              ? pressed * mix * 0.79 * (contact - water * Math.min(2, 1 / lastEdge - 1)) : 0
            const pigmentContact = Math.max(0, amount * (1 + 0.6 * contact) + 0.6 * correction) *
              (liner ? 1 + 2 * clamp(1.6 - r) : 1)
            const amt = pigmentContact * load * (1.65 - water * 0.51) * (wash ? 0.65 : 1) * mottling
            a[i + M] += amt
            if (lanes) {
              const pos = clamp(s * washBands - 0.5, 0, washBands - 1)
              const lo = Math.floor(pos) * 4, hi = Math.min(lo + 4, (washBands - 1) * 4)
              const t = pos - Math.floor(pos)
              const held = lanes.held
              for (let k = 0; k < 4; k++)
                a[i + R + k] += (held[lo + k] + (held[hi + k] - held[lo + k]) * t) * amt
              if (a[i + METAL] > 0) tile.raised = true
            } else {
              a[i + R] += this.ink[0] * amt
              a[i + G] += this.ink[1] * amt
              a[i + B] += this.ink[2] * amt
              if (this.metal > 0) {
                a[i + METAL] += amt * this.metal
                tile.raised = true
              }
            }
            // Concentrated paint adds to a pool's volume as well as its
            // pigment load. Additional passes deepen the same reservoir.
            const wet =
              Math.max(0, amount * (1 + contact) + correction) *
              water *
              (wash ? 3.55 : 2.15) *
              (sparse ? 0.25 : 1) *
              (0.78 + 0.34 * load)
            a[i + W] = Math.min(9, a[i + W] + wet)
            a[i + BOUND] =
              a[i + BOUND] * Math.max(0, 1 - wet * 0.29) +
              amt *
                (a[i + OIL] > 0.025 && water > 0
                  ? 0.003
                  : (1 - water * (0.971 - 0.3 * trap)) * (1 - 0.77 * saturated))
            if (a[i + W] > 0) wetted = true
          }
        if (wetted) layer.wake(key, tile)
      }
    if (lanes && this.refill) lanes.exchange(this.refill, water, first ? 0 : 0.04 + 0.055 * load)
    else if (washPickup && this.refill && contactArea > 0) {
      // Color at the tips transfers to the next stroke. The paint
      // feeding them from the belly gradually restores the chosen hue.
      const reload = first ? 0 : 0.04 + 0.055 * load
      const coverage = pickupArea / contactArea
      const tip: [number, number, number, number] = [...this.ink, this.metal]
      for (let k = 0; k < 4; k++) {
        const base = tip[k] + reload * (this.refill[k] - tip[k])
        const difference = pickupArea ? washPickup[k] / pickupArea - base : 0
        tip[k] = base + 0.78 * coverage * difference
        const next = base + 0.24 * coverage * difference
        if (k < 3) this.ink[k] = next
        else this.metal = clamp(next)
      }
      tip[3] = clamp(tip[3])
      this.residue = tip
    }
  }
}
