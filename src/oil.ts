import { BOUND, Layer, M, METAL, N, OIL, R, Tile, W, offset } from './paint.ts'
import { clamp, pigment, type Brush, type Residue } from './materials.ts'

// Low seven bits carry stiffness, bit 7 locks a coat. The high byte
// stores local roughness, so a set or buried coat retains its polish.
export const SET = 128
export function bodyCode(brush: Brush) {
  return 1 + Math.round(brush.stiffness ?? 72) | (Math.round(100 - (brush.polish ?? 100)) << 8)
}
export const groundIndex = (i: number) => (i >> 3) * 6

// Only a deliberately set coat resists lateral motion. An ordinary
// buried wet coat is still part of the paste under the brush.
export function fixedHeight(tile: Tile, i: number) {
  if ((tile.body?.[i >> 3] ?? 0) & SET) return tile.data[i + OIL]
  const g = tile.ground,
    k = groundIndex(i)
  return g && g[k + 5] & SET ? g[k] : 0
}

// Coverage of the fresh skin is shared by the oil and the dried wash
// underneath it. Setting the oil must preserve the visible gaps.
function exposed(tile: Tile, q: number) {
  return clamp(1 - (tile.data[q * 8 + OIL] - tile.ground![q * 6]) * 3.3)
}

// Keep the set coat out of the wet pigment reservoir. Only composite
// it for lighting, or when permanently setting the new skin.
export function showThrough(tile: Tile, q: number, out: Float32Array, dest: number) {
  const base = tile.ground!,
    k = q * 6
  if (!(base[k + 5] & SET)) return
  const alpha = exposed(tile, q)
  if (!alpha) return
  for (let c = 0; c < 4; c++) out[dest + c] += (base[k + 1 + c] - out[dest + c]) * alpha
}

// Preview into the shading buffer, or commit the exposed portion on set.
// The hidden pigment stays out of the fluid simulation.
export function showIntercoat(tile: Tile, q: number, out: Float32Array, dest: number) {
  const wash = tile.intercoat!,
    j = q * 5
  if (!wash[j]) return
  const visible = exposed(tile, q)
  if (!visible) return
  out[dest + BOUND] += wash[j] * visible
  for (let k = 0; k < 5; k++) out[dest + M + k] += wash[j + k] * visible
}

export function setPixel(tile: Tile, i: number) {
  if (tile.data[i + OIL] <= 0) return
  const body = (tile.body ??= new Uint16Array(N))
  body[i >> 3] |= SET
  if (tile.ground) {
    showThrough(tile, i >> 3, tile.oil!, i >> 1)
    if (tile.intercoat) {
      const q = i >> 3
      showIntercoat(tile, q, tile.data, i)
      tile.intercoat.fill(0, q * 5, q * 5 + 5)
    }
    const k = groundIndex(i)
    tile.ground[k] = tile.ground[k + 5] = 0
  }
}

const states = new WeakMap<Tile, { revision: number; wet: boolean }>()
function hasWetOil(tile: Tile) {
  if (!tile.oil) return false
  const cached = states.get(tile)
  if (cached?.revision === tile.revision) return cached.wet
  let wet = false
  for (let i = 0; i < N; i++)
    if (tile.data[i * 8 + OIL] > 0 && !((tile.body?.[i] ?? 0) & SET)) {
      wet = true
      break
    }
  states.set(tile, { revision: tile.revision, wet })
  return wet
}

export function canSetOil(layer: Layer) {
  for (const t of layer.tiles.values()) if (hasWetOil(t)) return true
  return false
}

export function setOil(layer: Layer) {
  for (const [key, t] of layer.tiles) {
    if (!hasWetOil(t)) continue
    const tile = layer.touch(key)
    for (let q = 0; q < N; q++) setPixel(tile, q * 8)
    tile.ground = tile.intercoat = undefined
  }
}

export function movable(tile: Tile, i: number) {
  if ((tile.body?.[i >> 3] ?? 0) & SET) return 0
  return Math.max(0, tile.data[i + OIL] - (tile.ground?.[groundIndex(i)] ?? 0))
}

// Store the last visible color under a new coat. An explicitly set base
// survives any number of wet passes until the artist sets the surface again.
export function bury(tile: Tile, i: number, height: number) {
  if (height <= 0 && !tile.ground) return
  const k = groundIndex(i)
  const a = (tile.ground ??= new Float32Array(N * 6))
  if (a[k + 5] & SET) return
  a[k] = Math.max(0, height)
  for (let c = 0; c < 4; c++) a[k + 1 + c] = tile.oil![(i >> 1) + c]
  a[k + 5] = tile.body?.[i >> 3] ?? 0
}

// Remove only the bound part of a wash from the mobile surface. Both
// reservoirs use the same extensive mass, RGB density and flake channels.
function seal(a: Float32Array, i: number, reservoir: Float32Array) {
  const j = (i >> 3) * 5
  const ratio = Math.min(1, a[i + BOUND] / a[i + M])
  for (let k = M; k <= METAL; k++) {
    const part = a[i + k] * ratio
    reservoir[j + k - M] += part
    a[i + k] -= part
  }
  a[i + BOUND] = 0
}

function reveal(a: Float32Array, i: number, reservoir: Float32Array) {
  const j = (i >> 3) * 5
  if (!reservoir[j]) return
  a[i + BOUND] += reservoir[j]
  for (let k = M; k <= METAL; k++) {
    a[i + k] += reservoir[j + k - M]
    reservoir[j + k - M] = 0
  }
}

export function setHeight(tile: Tile, i: number, next: number, dragging = false) {
  const a = tile.data
  const old = a[i + OIL]
  a[i + OIL] = next
  // A combined smudge carries the wet film with the paste. It must not
  // trap that same film again as the brush passes over its leading edge.
  if (next > 0.025 && a[i + BOUND] > 0 && a[i + M] > 0 && (!dragging || !a[i + W])) {
    if (old <= 0.025) seal(a, i, (tile.stain ??= new Float32Array(N * 5)))
    else if (next > old && (tile.ground?.[groundIndex(i)] ?? 0) > 0.025)
      seal(a, i, (tile.intercoat ??= new Float32Array(N * 5)))
  }
  if (tile.intercoat && next <= (tile.ground?.[groundIndex(i)] ?? 0) + 0.0001)
    reveal(a, i, tile.intercoat)
  if (next <= 0.025 && tile.stain) reveal(a, i, tile.stain)
}

// A wake carries suspended pigment only. Subtract exactly what was pushed.
// Under masking fluid (a negative bound) all of the pigment is sealed.
export function displace(tile: Tile, i: number, fraction: number) {
  const a = tile.data
  if (a[i + W] > 0) {
    const mass = a[i + M]
    if (mass > a[i + BOUND] && a[i + BOUND] >= 0) {
      const keep = 1 - fraction * (1 - a[i + BOUND] / mass)
      for (let k = M; k <= METAL; k++) a[i + k] *= keep
    }
    a[i + W] *= 1 - fraction
  }
  if (tile.damp) tile.damp[i >> 3] *= 1 - fraction
}

export function uncover(tile: Tile, i: number) {
  const a = tile.ground,
    k = groundIndex(i)
  // Removing a whole skin restores its stored height exactly. Repeated
  // subtraction of floating point heights can leave a false raised film.
  setHeight(tile, i, a?.[k] ?? 0)
  if (!a?.[k]) {
    if (tile.body) tile.body[i >> 3] = 0
    return
  }
  for (let c = 0; c < 4; c++) tile.oil![(i >> 1) + c] = a[k + 1 + c]
  if (tile.body) tile.body[i >> 3] = a[k + 5]
  a[k] = a[k + 5] = 0
}

// Load bands of different widths along the tool. A fine thread of the
// other pigment follows the main seam. Pigments mix in optical density.
export function loadBands(brush: Brush, ink: Residue, count: number, phase: number) {
  const out = new Float32Array(count * 4)
  const second = brush.split && pigment(brush.split)
  const seam = 1 - (brush.balance ?? 32) / 100
  for (let j = 0; j < count; j++) {
    let mix = 0
    if (second) {
      const s = j / (count - 1)
      const d = s - seam + 0.023 * Math.sin(35 * s + phase)
      const blend = clamp(0.5 + d * 3.5)
      const thread = Math.exp(-((d + 0.19) ** 2) * 970) - 0.66 * Math.exp(-((d - 0.105) ** 2) * 1410)
      const fleck = Math.sin(77 * s + phase) * Math.sin(117 * s)
      mix = clamp(blend + thread * 0.53 + fleck * (0.09 + 0.55 * blend * (1 - blend)))
    }
    for (let c = 0; c < 3; c++) out[j * 4 + c] = ink[c] + mix * ((second ? second[c] : ink[c]) - ink[c])
    out[j * 4 + 3] = ink[3] ?? 0
  }
  return out
}

// Withdraw mobile water and its suspended pigment before painting the
// footprint. Scatter only after the entire contact, including tile seams.
export class Wake {
  data = new Float32Array(1024)
  count = 0
  // The cell each record left. Masking fluid turns a share back there.
  private sources: Float32Array[] = []
  private cells = new Uint16Array(128)

  push(a: Float32Array, i: number, u: number, v: number, fraction: number) {
    if (this.count === this.data.length) {
      const larger = new Float32Array(this.count * 2)
      larger.set(this.data)
      this.data = larger
      const cells = new Uint16Array(this.count / 4)
      cells.set(this.cells)
      this.cells = cells
    }
    this.sources[this.count >> 3] = a
    this.cells[this.count >> 3] = i
    const amount = a[i + BOUND] < 0 ? 0 : Math.max(0, a[i + M] - a[i + BOUND]) * fraction
    const ratio = amount / Math.max(1e-12, a[i + M])
    const d = this.data
    d[this.count++] = u
    d[this.count++] = v
    d[this.count++] = a[i + W] * fraction
    d[this.count++] = amount
    for (let k = R; k <= METAL; k++) d[this.count++] = a[i + k] * ratio
  }

  flush(layer: Layer) {
    if (!this.count) return
    // A wake can cross the same seam hundreds of times. Record the
    // first write once per destination, preserving the order of deposits.
    const touched = new Map<number, Tile>()
    let key = -1,
      tile: Tile | undefined
    const d = this.data
    for (let i = 0; i < this.count; i += 8) {
      const u = d[i],
        v = d[i + 1]
      const x = u | 0,
        y = v | 0,
        fx = u - x,
        fy = v - y
      for (let corner = 0; corner < 4; corner++) {
        const weight = (corner & 1 ? fx : 1 - fx) * (corner & 2 ? fy : 1 - fy)
        if (!weight) continue
        const a = x + (corner & 1),
          b = y + (corner >> 1)
        const next = layer.key(a, b)
        if (!tile || next !== key) {
          key = next
          tile = touched.get(key)
          if (!tile) {
            tile = layer.touch(key, 'film')
            layer.wake(key, tile)
            touched.set(key, tile)
          }
        }
        const j = offset(a, b), dest = tile.data
        if (dest[j + BOUND] < 0) {
          // A sealed cell never takes water, or the solver would lift its
          // resist. That share stays in the cell it came from.
          const from = this.sources[i >> 3], c = this.cells[i >> 3]
          for (let k = W; k <= METAL; k++) from[c + k] += d[i + 2 + k] * weight
          continue
        }
        for (let k = W; k <= METAL; k++) dest[j + k] += d[i + 2 + k] * weight
        if (dest[j + METAL] > 0) tile.raised = true
      }
    }
    this.count = 0
    this.sources.length = 0
  }
}
