import { Layer, M, N, OIL, Tile, W, offset } from './paint.ts'
import { liftTufts, stainTufts } from './bristles.ts'
import {
  clamp,
  index,
  noise,
  pasteRelief,
  pools,
  papers,
  texture,
  type Paper,
  type Brush,
  type Point,
  type Residue,
} from './materials.ts'
import { bodyCode, setHeight, displace, bury, fixedHeight, loadBands, movable, SET, Wake } from './oil.ts'

const smooth = (v: number) => {
  v = clamp(v)
  return v * v * (3 - 2 * v)
}
const peak = (v: number) => Math.exp(-v * v)
const bands = 128
type Area = [left: number, top: number, right: number, bottom: number]
type Section = Point & { dx: number; dy: number; radius: number; roll: number }

// Shared by the blade guide and contact solver. Tilt along the stroke
// changes the cutting angle. Across the stroke it rolls the loaded edge.
export function bladeAngle(angle: number, dx: number, dy: number, tiltX = 0, tiltY = 0) {
  return clamp((angle * Math.PI) / 180 + (tiltX * dx + tiltY * dy) / 130, -Math.PI / 3, Math.PI / 3)
}

// Rasterize the *swept edge* of a loaded blade. Successive strips share
// their end plane. A point on the paper receives one coat per pass, even
// when the stylus sends many samples or the pressure changes mid-stroke.
export class Impasto {
  brush: Brush
  layer: Layer
  private seed: number
  private phase: number
  private body: number
  private finishCode: number
  private tooth: Float32Array
  private grain: number
  private load: Float32Array
  private paint: Float32Array
  private nextPaint: Float32Array = new Float32Array(bands * 4)
  private picked = new Float32Array(bands * 5)
  private paste = pasteRelief()
  private wake = new Wake()
  private supply: number
  private capacity: number
  private last?: Point
  private pendingDot = false
  private edge?: Section
  private distance = 0
  private remaining = 0
  private dx = 1
  private dy = 0
  private count = 0
  private cells = new Float32Array(8192)
  private volume = 0
  private rows = new Float64Array(1024)
  private highest = 0
  private lastRow = 0
  private lastMass = 0
  private lastWeight = 0
  private lastCells = new Float32Array(8192)
  private lastCount = 0
  private tiles = new Map<number, Tile>()
  // The parts of the painting that this strip and the last one cover.
  private area: Area = [0, 0, 0, 0]
  private lastArea: Area = [0, 0, 0, 0]
  residue?: Residue

  constructor(layer: Layer, brush: Brush, seed: number, ink: Residue, paper: Paper, stain?: Residue) {
    this.brush = brush
    this.layer = layer
    this.seed = seed
    this.phase = (seed % 997) * 0.0063
    this.finishCode = bodyCode(brush)
    this.body = (brush.stiffness ?? 72) / 100
    this.tooth = texture(paper)
    this.grain = papers[paper].tooth
    this.load = loadBands(brush, ink, bands, this.phase)
    this.paint = this.load.slice()
    if (stain) stainTufts(this.paint, bands, stain)
    this.capacity = brush.limited
      ? brush.size ** 2 * (0.6 + brush.thickness * 0.12) * (brush.load / 100) ** 2
      : Infinity
    this.supply = this.capacity
  }

  preview(layer: Layer): Impasto {
    // Called only between complete blade contacts. No mutable reservoir
    // or tile in a speculative stroke can leak into the recorded stroke.
    return Object.assign(Object.create(Impasto.prototype), this, {
      layer,
      paint: this.paint.slice(),
      nextPaint: new Float32Array(bands * 4),
      picked: new Float32Array(bands * 5),
      lastCells: this.lastCells.slice(0, Math.max(8192, this.lastCount)),
      wake: new Wake(),
      rows: new Float64Array(1024),
      cells: new Float32Array(8192),
      tiles: new Map(),
    })
  }

  private random() {
    this.seed = (Math.imul(1664525, this.seed) + 1013904223) >>> 0
    return this.seed / 4294967296
  }

  private radius(p: Point) {
    const size = this.brush.size * 0.5
    const tube = this.brush.shape === 'tube'
    return Math.max(1.15, size * (tube ? 0.34 : 1) * (0.09 + 0.91 * p.pressure))
  }

  private section(p: Point): Section {
    const tx = (p.tiltX ?? 0) / 65,
      ty = (p.tiltY ?? 0) / 65
    const roll = clamp((this.brush.roll ?? 36) / 100 + tx * this.dy - ty * this.dx, -1, 1)
    const angle = this.brush.shape === 'tube' ? 0 :
      bladeAngle(this.brush.angle ?? 0, this.dx, this.dy, p.tiltX, p.tiltY)
    const x = Math.cos(angle),
      y = Math.sin(angle)
    return {
      ...p,
      dx: this.dx * x - this.dy * y,
      dy: this.dy * x + this.dx * y,
      radius: this.radius(p),
      roll,
    }
  }

  to(p: Point) {
    const prev = this.last,
      shape = this.brush.shape
    const dots = shape === 'spray' || shape === 'stipple'
    this.last = p
    if (!prev) {
      this.pendingDot = dots
      this.remaining = dots ? Math.max(2, this.radius(p) * 0.53) : 0
      return
    }
    const dx = p.x - prev.x,
      dy = p.y - prev.y,
      len = Math.hypot(dx, dy)
    if (len < 0.0001) {
      if (prev.pressure > p.pressure) this.last = prev
      return
    }
    if (this.pendingDot) {
      this.scatter(prev)
      this.pendingDot = false
      this.remaining = Math.max(2, this.radius(prev) * 0.53)
    }
    if (!dots && !this.edge) {
      this.dx = dx / len
      this.dy = dy / len
      this.edge = this.section(prev)
      this.remaining = clamp(this.edge.radius * 0.16, 1, 4)
    }
    while (this.remaining <= len && this.supply > 0) {
      const t = this.remaining / len
      const point = {
        x: prev.x + dx * t,
        y: prev.y + dy * t,
        pressure: prev.pressure + (p.pressure - prev.pressure) * t,
        tiltX: (prev.tiltX ?? 0) * (1 - t) + (p.tiltX ?? 0) * t,
        tiltY: (prev.tiltY ?? 0) * (1 - t) + (p.tiltY ?? 0) * t,
      }
      if (dots) this.scatter(point)
      else this.advance(point)
      const radius = this.radius(point)
      this.remaining += dots ? Math.max(1, radius * 0.53) : clamp(radius * 0.21, 1, 15)
    }
    this.remaining -= len
  }

  private advance(p: Point) {
    const a = this.edge!
    const x = p.x - a.x,
      y = p.y - a.y,
      length = Math.hypot(x, y)
    if (length < 0.001) return
    const bend = Math.min(0.84, 0.35 + length / a.radius)
    this.dx = this.dx * (1 - bend) + (bend * x) / length
    this.dy = this.dy * (1 - bend) + (bend * y) / length
    const len = Math.hypot(this.dx, this.dy)
    if (len < 0.35 || this.dx * x + this.dy * y <= 0) {
      this.dx = x / length
      this.dy = y / length
      this.edge = this.section(a)
    } else {
      this.dx /= len
      this.dy /= len
    }
    const b = this.section(p)
    this.sweep(this.edge!, b, length, false)
    this.edge = b
    this.distance += length
  }

  finish() {
    const p = this.last
    if (p && this.pendingDot) {
      this.scatter(p)
      this.pendingDot = false
    }
    if (!p || this.brush.shape === 'spray' || this.brush.shape === 'stipple') return
    if (!this.edge) {
      this.edge = this.section(p)
      const r = this.edge.radius
      // A stationary press leaves the curved impression of the blade.
      this.edge.x -= r * 0.4
      this.advance({ ...p, x: p.x + r * 0.21 })
    } else this.advance(p)
    const a = this.edge
    const length = a.radius * (this.brush.shape === 'tube' ? 1.15 : 0.22 + (this.brush.lift ?? 74) * 0.009)
    const b = { ...a, x: a.x + length * this.dx, y: a.y + length * this.dy }
    this.sweep(a, b, length, true)
    if (this.residue && this.brush.contactVersion === 3 && this.brush.shape === 'knife')
      this.residue = liftTufts(this.paint, bands)
  }

  private sweep(a: Section, b: Section, length: number, lifting: boolean) {
    if (!this.supply || !this.brush.load) return
    const brush = this.brush,
      blade = brush.blade ?? 'round'
    const tube = brush.shape === 'tube'
    const lift = (brush.lift ?? 74) / 100
    const rough = (brush.texture ?? 0) * 0.01
    const stiff = this.body
    const first = this.distance === 0
    const front = first ? a.radius * (tube ? 1 : 0.78) : 0
    const x0 = a.x - a.dx * front,
      y0 = a.y - a.dy * front
    const pad = Math.max(a.radius, b.radius) * (1.15 + 0.18 * rough) + 2
    // Bound by the four corners of the swept strip, not the entire brush.
    const ax = Math.abs(a.dy) * pad,
      ay = Math.abs(a.dx) * pad
    const bx = Math.abs(b.dy) * pad,
      by = Math.abs(b.dx) * pad
    const left = Math.max(0, Math.floor(Math.min(a.x - ax, x0 - ax, b.x - bx)))
    const right = Math.min(this.layer.width, Math.ceil(Math.max(a.x + ax, x0 + ax, b.x + bx)))
    const top = Math.max(0, Math.floor(Math.min(a.y - ay, y0 - ay, b.y - by)))
    const bottom = Math.min(this.layer.height, Math.ceil(Math.max(a.y + ay, y0 + ay, b.y + by)))
    this.area = [left, top, right, bottom]
    const depth = ((0.14 + brush.thickness * 0.059) * brush.load) / 100
    const mouth = blade === 'square' || blade === 'comb' ? 0.035 : blade === 'flex' ? 0.73 : 0.56
    const phase = this.phase
    const flex = blade === 'flex'
    const breakup = rough * rough
    // On a smooth blade the front and side should each be one continuous lip.
    // Keep the grain strongest as the knife peels off the sheet.
    const edgeGrain = 0.24 + 0.76 * breakup
    // Long first and lift contacts can be much wider than the intervening
    // strips. Reserve a single scratch array for the expected contact area.
    if (!tube && (first || lifting)) {
      const estimate = Math.ceil(a.radius * a.radius * (first ? 0.76 : 1.28)) * 9
      if (estimate > this.cells.length) this.cells = new Float32Array(estimate)
    }
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++) {
        const u = x + 0.5 - a.x,
          v = y + 0.5 - a.y
        const start = u * a.dx + v * a.dy
        if (start < 0 && !first) continue
        const end = (b.x - x - 0.5) * b.dx + (b.y - y - 0.5) * b.dy
        if (end <= 0) continue
        const t = start <= 0 ? 0 : start / (start + end)
        const at = this.distance + (start < 0 ? start : length * t)
        const pressure = a.pressure + (b.pressure - a.pressure) * t
        const roll = a.roll + (b.roll - a.roll) * t
        const cross = (v * a.dx - u * a.dy) * (1 - t) + ((y + 0.5 - b.y) * b.dx - (x + 0.5 - b.x) * b.dy) * t
        const radius = a.radius + (b.radius - a.radius) * t
        const peel = lifting ? smooth(t) : 0
        const tip = lifting ? t : 0
        const r = radius * (1 - (tube ? 0 : Math.min(0.96, 0.91 * lift + 0.35 * (1 - pressure))) * peel)
        const s = (cross - roll * radius * 0.31 * peel) / Math.max(0.65, r)
        if (Math.abs(s) > 1.35) continue
        const k = index(x + (this.seed & 511), y + (this.seed >> 9))
        const paste = this.paste[k],
          grain = pools[k]
        const dist = at / Math.max(5, brush.size)
        const ripple = (grain * 1.52 + paste * 1.04 + noise[k] * 0.19) * Math.min(1, radius / 17) *
          (tube ? 1 : edgeGrain + 0.36 * peel)
        const arc = (blade === 'diamond' ? Math.abs(s) : s * s) * mouth
        const toe =
          at +
          radius *
            (0.34 -
              arc +
              roll * s * 0.13 +
              0.06 * Math.sin(4.8 * s + phase) +
              0.023 * Math.cos(9 * s + phase)) +
          ripple
        const bend = Math.sin(3.2 * dist + phase)
        const flank = s + 0.052 * bend + 0.012 * Math.sin(6 * dist + phase)
        // As the edge peels up, thinner parts of the load pinch off first.
        // Keep fractures coherent over several pixels along the same fold.
        const strain = (tube ? 0 : stiff * (0.06 + breakup) * (0.58 + 1.2 * peel + 0.86 * (1 - pressure)))
        const tear = strain * (paste * 0.93 + grain + 0.43 * Math.sin(17 * dist + phase))
        const side = (1 - Math.abs(flank)) * r + ripple * (0.8 + rough * 1.9) + tear * Math.min(6, r * 0.21)
        const endDist = lifting ? end - arc * r * 0.68 : Infinity
        let mask: number, z: number, bank: number
        if (tube) {
          const d = s * s + (at < 0 ? (at / radius) ** 2 : tip * tip)
          if (d >= 1) continue
          mask = clamp((1 - d) * radius)
          z = Math.sqrt(1 - d) * (1.15 + 0.3 * Math.sin(dist * 8 + phase) + 1.6 * tip)
          bank = 0
        } else {
          const d = Math.min(side, toe + tear * Math.min(4, r * 0.15), endDist)
          const foot = brush.smear ? Math.min(1, r / 8) * (0.32 + rough * 1.12) : 0
          if (d <= -5 * foot) continue
          const bevel = clamp(r * 0.25, 1.05, 5 + 1.8 * foot) * (1 + 0.18 * roll * s)
          mask = smooth(d / bevel)
          if (foot && d < bevel) {
            // Pressure squeezes a thin skirt out from under the heavy
            // roll. Its broken edge follows the actual weave of the sheet.
            const tooth = this.tooth[index(x, y)] * this.grain
            const edge = d + foot * (2.3 + tooth * 2.1 + grain * 1.25 + paste)
            const contact = smooth(edge / (bevel * 0.65))
            mask += (1 - mask) * contact * 0.071 * foot
          }
          const rim = peak((toe - 0.8 * bevel) / (r * 0.135 + 1.9))
          bank = peak((side - 0.84 * bevel) / (r * 0.115 + 0.95))
          const high = (1 + roll * s) * 0.5
          const liftPeak = lifting ? lift * peak((tip - 0.73) / 0.23) * peak((s - 0.23 * roll) / 0.55) : 0
          // Pressure planes the wet bed. The displaced load thickens toward
          // the raised edge and narrows into a tucked fold on a flexible blade.
          const fold = flank - roll * (0.62 - 0.27 * peel) - 0.1 * bend
          const crease = peak(fold / 0.115)
          const planes = 0.5 + 0.25 * s * s + 0.52 * roll * s +
            0.1 * Math.cos(4 * s - dist * 2 + phase) + stiff * 0.3 * peak(fold / 0.38)
          const lip = (rim * (0.32 + high * 0.68) + bank * (0.10 + high * 2.18)) *
            clamp(1 + tear * 0.62, 0.28, 1.6)
          z = planes + (0.16 + 0.94 * stiff) *
            (lip + 0.38 * crease * smooth(dist * 2.7) + 2.36 * liftPeak + 0.64 * peel)
          if (flex) {
            const curl = (roll < 0 ? -flank : flank) + 0.05 * bend
            const hinge = curl - (0.71 - 0.34 * peel) + 0.04 * grain
            const tucked = peak(hinge / (hinge < 0 ? 0.087 : 0.26))
            z += 1.65 * Math.abs(roll) * stiff * (1.4 * tucked - 0.23 * peak((hinge + 0.12) / 0.125))
          }
          const groove = (s + 0.058 * bend) * radius + ripple * 0.26
          z += 0.012 * Math.cos(groove * 1.04 + phase)
          if (blade === 'comb') {
            const comb = groove + 1.9 * Math.sin(0.17 * groove + phase) + 1.05 * Math.sin(5 * dist + phase)
            const notch = 0.5 + 0.5 * Math.cos(comb * 0.77)
            z *= 0.12 + 1.35 * notch * notch
            mask *= 0.28 + 0.72 * notch
          }
          z += rough * (paste * (0.36 + 0.16 * rough) + grain * 0.28 + noise[k] * breakup * 0.064) * (1 + bank + rim)
          if (rough > 0.45) mask *= smooth(1.3 + rough * (paste * 2.55 + 0.68 * noise[k] - 0.4))
        }
        if (!mask) continue
        const trace = s + 0.086 * Math.sin(dist * 3.2 + phase + s * 2) + 0.012 * ripple + roll * peel * 0.32
        const amount = depth * mask * Math.max(0.045, z) * (0.31 + 0.69 * pressure)
        this.contact(
          x,
          y,
          amount,
          mask,
          trace,
          tube ? 0 : 0.915 + pressure * 0.085,
          bank,
          s,
          Math.max(0, ((at - this.distance + front) / (length + front)) * Math.ceil((length + front) / 5)),
        )
      }
    this.deposit(a, b)
  }

  // Stiff paste pulls away in clusters. A flick separates a few large,
  // stretched drops from the fine mist surrounding them.
  private scatter(p: Point) {
    const brush = this.brush,
      spray = brush.shape === 'spray'
    const radius = this.radius(p)
    if (!brush.load) return
    const n = Math.ceil((spray ? 8 : 6) + Math.sqrt(radius) * 1.4)
    const rough = (brush.texture ?? 0) / 100
    const depth = ((0.14 + brush.thickness * 0.061) * brush.load) / 100
    for (let dot = 0; dot < n && this.supply > 0; dot++) {
      const a = this.random() * 2 * Math.PI,
        dx = Math.cos(a),
        dy = Math.sin(a)
      const d = radius * (spray ? this.random() : Math.sqrt(this.random()) * 0.83)
      const r = Math.max(
        1.05,
        radius * (spray ? 0.016 + 0.15 * this.random() ** 4 : 0.16 + 0.19 * this.random()),
      )
      const stretch = spray ? 1 + this.random() ** 4 * 2.5 : 1.16 + 0.31 * Math.sin(a * 3 + this.phase)
      const cx = p.x + dx * d,
        cy = p.y + dy * d
      const span = r * stretch + 1
      const left = Math.max(0, Math.floor(cx - span)),
        right = Math.min(this.layer.width, Math.ceil(cx + span))
      const top = Math.max(0, Math.floor(cy - span)),
        bottom = Math.min(this.layer.height, Math.ceil(cy + span))
      this.area = [left, top, right, bottom]
      const trace = clamp((dx * d) / radius + this.random() * 0.48 - 0.24, -1, 1)
      for (let y = top; y < bottom; y++)
        for (let x = left; x < right; x++) {
          const vx = (x + 0.5 - cx) / r,
            vy = (y + 0.5 - cy) / r
          const u = (vx * dx + vy * dy) / stretch,
            v = vy * dx - vx * dy
          if (spray && Math.abs(u) >= 1) continue
          const grain = this.paste[index(x + this.seed, y + (this.seed >> 9))]
          const edge = spray ? u * u + v * v * (1 - u * 0.8) : u * u + v * v + grain * (0.18 + rough * 0.77)
          if (edge >= 1) continue
          const mask = clamp((1 - edge) * (spray ? r : Math.min(r, 2.8)))
          const ridge = peak((u - 0.26 + v * 0.42) * 3) * peak(v * 1.32)
          const z = spray
            ? Math.sqrt(1 - edge) * Math.min(1.4, r * 0.28)
            : Math.max(0.06, 0.56 * (1 - edge) + (0.42 + 0.80 * this.body) * ridge + grain * rough * 0.34)
          this.contact(x, y, depth * z * mask * p.pressure, mask, trace + 0.2 * v, 0, 0, v)
        }
      this.deposit()
    }
  }

  // Leveling the bed can still edit the strip before this one.
  private touch(key: number) {
    const [left, top, right, bottom] = this.area
    if (!this.lastCount) return this.layer.sculpt(key, left, top, right, bottom)
    const [a, b, c, d] = this.lastArea
    return this.layer.sculpt(key, Math.min(left, a), Math.min(top, b), Math.max(right, c), Math.max(bottom, d))
  }

  // Gather before editing. Flatten mobile paint into a common bed and
  // return the displaced volume along the loaded lip. The new paint has
  // a separate budget, so planing cannot refill a depleted knife.
  private contact(
    x: number,
    y: number,
    amount: number,
    mask: number,
    trace: number,
    force: number,
    bank: number,
    side: number,
    row = 0,
  ) {
    const key = this.layer.key(x, y)
    let tile = this.tiles.get(key)
    if (!tile) {
      tile = this.touch(key)
      tile.oil ??= new Float32Array(N * 4)
      tile.body ??= new Uint16Array(N)
      this.tiles.set(key, tile)
    }
    const i = offset(x, y)
    // A loaded blade compresses the whole wet stack. A set foundation
    // cannot yield, even when a later coat above it is still workable.
    const available = Math.max(0, tile.data[i + OIL] - fixedHeight(tile, i))
    const firmness = (tile.body![i >> 3] & 127) * 0.01
    const yieldRate = 1 - (0.012 + 0.022 * firmness) * firmness
    const cut = available * mask * force * yieldRate * ((this.brush.drag ?? 100) / 100)
    const weight = mask * (1 + bank * 0.78)
    const band = Math.round(clamp(0.5 + 0.5 * trace) * (bands - 1))
    if (available > 0 && this.brush.pickup) {
      const k = band * 5,
        take = Math.min(4, available) * mask * yieldRate
      for (let c = 0; c < 4; c++) this.picked[k + c] += tile.oil![(i >> 1) + c] * take
      this.picked[k + 4] += take
    }
    if (this.count + 9 > this.cells.length) {
      const larger = new Float32Array(this.count * 2)
      larger.set(this.cells)
      this.cells = larger
    }
    const data = this.cells
    data[this.count++] = x
    data[this.count++] = y
    data[this.count++] = amount
    data[this.count++] = cut
    data[this.count++] = weight
    data[this.count++] = band
    data[this.count++] = side
    data[this.count++] = mask
    data[this.count++] = row
    this.volume += amount
    // Overlapping transverse strips reconstruct the *local* height of
    // the old bed. Use identical weights on withdrawal and return, so a
    // change of pressure, slicing direction or tile never loses material.
    const b = (row | 0) * 2,
      f = row % 1
    this.rows[b] += cut * (1 - f)
    this.rows[b + 1] += weight * (1 - f)
    this.rows[b + 2] += cut * f
    this.rows[b + 3] += weight * f
    this.highest = Math.max(this.highest, b + 4)
  }

  // Equalize the pressure at the seam of the two most recent strips.
  // Each transfer is subtracted and returned with the same weight. Do
  // this to the displaced bed only, preserving the new paint's texture.
  private levelBed() {
    const rows = this.rows
    const before = this.lastMass
    // Exchange only between adjacent rows and match the shared endpoint
    // exactly, including on pressure changes. Unpainted gaps carry no load.
    for (let pass = 0; pass < 3; pass++) {
      for (let k = (pass & 1) * 2; k + 3 < this.highest; k += 4) {
        const a = rows[k + 1],
          b = rows[k + 3]
        if (!a || !b) continue
        const d = (rows[k] - rows[k + 2]) / (a + b)
        rows[k] -= d * b
        rows[k + 2] += d * a
      }
    }
    if (this.lastWeight && rows[1]) {
      rows[0] = (before * this.lastWeight + rows[0] * rows[1]) / (this.lastWeight + rows[1])
    }
    const delta = rows[0] - before
    if (!delta || !rows[1]) return
    const cells = this.lastCells
    for (let j = 0; j < this.lastCount; j += 9) {
      const f = 1 - Math.abs(cells[j + 8] - this.lastRow)
      if (f <= 0) continue
      const change = delta * f * cells[j + 4]
      const x = cells[j],
        y = cells[j + 1],
        key = this.layer.key(x, y)
      let tile = this.tiles.get(key)
      if (!tile) {
        tile = this.touch(key)
        this.tiles.set(key, tile)
      }
      const idx = offset(x, y) + OIL
      tile.data[idx] = Math.max(0, tile.data[idx] + change)
    }
  }

  private deposit(start?: Section, end?: Section) {
    if (!this.count) {
      this.lastCount = this.lastWeight = this.lastMass = 0
      return
    }
    const brush = this.brush
    const charge = brush.limited
      ? Math.min(1, (this.supply / this.capacity) * 2.1, this.supply / this.volume)
      : 1
    for (let i = 0; i < this.highest; i += 2) {
      if (this.rows[i + 1]) this.rows[i] /= this.rows[i + 1]
    }
    if (brush.shape === 'knife') this.levelBed()
    const pickup = (brush.pickup ?? 0) / 100
    // A stained blade still sheds its load when pickup is dialed to zero.
    const exchange = pickup || (brush.dirty && brush.shape === 'knife' && brush.contactVersion === 3)
    const cells = this.cells
    if (exchange) {
      for (let b = 0; b < bands; b++) {
        const k = b * 5,
          n = this.picked[k + 4]
        const rate = pickup * (0.052 + 0.81 * pickup) * (1 - 0.34 * this.body) * clamp(n * 0.5)
        for (let c = 0; c < 4; c++) {
          const j = b * 4 + c,
            held = this.paint[j]
          const stain = n ? this.picked[k + c] / n : held
          this.nextPaint[j] = held + rate * (stain - held) + (0.19 - 0.165 * pickup) * (this.load[j] - held)
        }
      }
      this.picked.fill(0)
    }
    for (let j = 0; j < this.count; j += 9) {
      const x = cells[j],
        y = cells[j + 1],
        add = cells[j + 2] * charge,
        cut = cells[j + 3]
      const tile = this.tiles.get(this.layer.key(x, y))!,
        a = tile.data,
        i = offset(x, y)
      const h = a[i + OIL],
        base = Math.max(0, h - cut)
      const row = cells[j + 8],
        b = (row | 0) * 2,
        f = row % 1
      const fill = (this.rows[b] * (1 - f) + this.rows[b + 2] * f) * cells[j + 4]
      const band = cells[j + 5],
        side = cells[j + 6]
      const next = base + fill + add
      if (next <= 0) continue
      const color = tile.oil!,
        at = i >> 1
      const active = movable(tile, i)
      const blend = pickup * Math.min(0.55, active * 0.14) * (1 - this.body * 0.72)
      const cover = h < 0.01 || (brush.smear && tile.body![i >> 3] & SET) ? 1 : clamp(add * 3.4) * (1 - blend)
      if (add > 0) {
        bury(tile, i, base)
        // Color moves continuously through the load, even across two
        // strips with very different underlying pigments.
        const progress = row / (this.highest / 2 - 1)
        for (let c = 0; c < 4; c++) {
          const j = band * 4 + c,
            from = this.paint[j]
          const tint = exchange ? from + (this.nextPaint[j] - from) * progress : from
          color[at + c] += (tint - color[at + c]) * cover
        }
        tile.body![i >> 3] = this.finishCode
      }
      if (a[i + M] > 0 || a[i + W] > 0 || tile.damp) {
        const fraction =
          cells[j + 7] * clamp((add + fill) * 1.6) * Math.min(1, (1 + next) / Math.max(0.01, a[i + W]))
        if (a[i + W] > 0) {
          const d = Math.min(10, brush.size * 0.11)
          let vx = d * (this.dx * 0.64 - this.dy * side)
          let vy = d * (this.dy * 0.64 + this.dx * side)
          if (brush.smear && start && end) {
            // Escape along the blade toward the nearest shoulder. A
            // fixed push down the stroke leaves stripes whenever the
            // destination straddles the next swept section.
            const t = row / (this.highest / 2 - 1)
            const radius = start.radius + t * (end.radius - start.radius)
            const sx = start.dx + t * (end.dx - start.dx)
            const sy = start.dy + t * (end.dy - start.dy)
            const forward = Math.min(19, 0.36 * radius) * (1 - 0.36 * Math.abs(side))
            const lateral = radius * ((side < 0 ? -1.04 : 1.04) - 0.65 * side)
            vx = forward * this.dx - lateral * sy
            vy = forward * this.dy + lateral * sx
          }
          const u = clamp(x + vx, 0, this.layer.width - 1)
          const v = clamp(y + vy, 0, this.layer.height - 1)
          this.wake.push(a, i, u, v, fraction)
        }
        displace(tile, i, fraction)
      }
      setHeight(tile, i, next)
      tile.raised = true
    }
    this.wake.flush(this.layer)
    if (exchange) {
      const loaded = this.paint
      this.paint = this.nextPaint
      this.nextPaint = loaded
    }
    if (brush.dirty) {
      const v = (bands >> 1) * 4
      this.residue = [this.paint[v], this.paint[v + 1], this.paint[v + 2], this.paint[v + 3]]
    }
    this.supply = Math.max(0, this.supply - this.volume * charge)
    this.tiles.clear()
    if (brush.shape === 'knife') {
      const reuse = this.lastCells
      this.lastCells = this.cells
      this.cells = reuse
      this.lastArea = this.area
      this.lastCount = this.count
      this.lastRow = this.highest / 2 - 1
      this.lastMass = this.rows[this.highest - 2]
      this.lastWeight = this.rows[this.highest - 1]
    }
    this.rows.fill(0, 0, this.highest)
    this.highest = this.volume = this.count = 0
  }
}
