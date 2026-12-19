import { clamp } from './materials.ts'
import { SIDE, STRIDE, OIL, type Layer } from './paint.ts'

// A guide at canvas resolution, shared by both print paths. The two
// orientation channels store (cos 2θ, sin 2θ) times local coherence:
// opposite sides of a bristle groove reinforce each other. The other
// channels record granulation sites and oil coverage left by the solver.
export function paintGuide(layer: Layer, top = 0, h = layer.height, left = 0, w = layer.width) {
  const data = new Uint8ClampedArray(w * h * 4)
  const raised = [...layer.tiles.values()].some(
    (t) => t.oil && t.y + SIDE > top && t.y < top + h && t.x + SIDE > left && t.x < left + w,
  )
  const z = raised ? new Float32Array(w * h) : undefined
  for (const tile of layer.tiles.values()) {
    if (tile.x >= left + w || tile.x + SIDE <= left) continue
    const x0 = Math.max(0, left - tile.x)
    for (let y = Math.max(top - tile.y, 0); y < SIDE && y + tile.y < top + h; y++) {
      let i = y * SIDE + x0
      let p = (y + tile.y - top) * w + tile.x + x0 - left
      for (let x = x0; x < SIDE && x + tile.x < w + left; x++, p++, i++) {
        if (z) z[p] = tile.data[i * STRIDE + OIL]
        data[4 * p + 2] = tile.traps?.[i] ?? 0
        data[4 * p + 3] = tile.data[i * STRIDE + OIL] * 2.6 * 255
      }
    }
  }
  if (!z) return data
  // Smooth the orientation, never the heights. A separable binomial
  // filter only needs a rolling window of rows, even for a large print.
  const row = new Float32Array((w + 4) * 2)
  const window = Array.from({ length: 5 }, () => new Float32Array(w * 2))
  for (let y = -2; y < h + 2; y++) {
    const centre = Math.min(h - 1, Math.max(0, y))
    const prev = Math.max(0, centre - 1) * w,
      next = Math.min(h - 1, centre + 1) * w
    const cy = centre * w
    for (let x = 0; x < w; x++) {
      const dx = z[cy + Math.min(w - 1, x + 1)] - z[cy + Math.max(0, x - 1)]
      const dy = z[next + x] - z[prev + x]
      const k = 1 / (dx * dx + dy * dy + 0.004)
      row[4 + 2 * x] = (dx * dx - dy * dy) * k
      row[5 + 2 * x] = 2 * dx * dy * k
    }
    // The GPU guide clamps the filter footprint to the first and last
    // columns. Mirror that here, just as for the rows above and below.
    for (let c = 0; c < 2; c++) {
      row[c] = row[2 + c] = row[4 + c]
      row[2 * w + 4 + c] = row[2 * w + 6 + c] = row[2 * w + 2 + c]
    }
    const line = window[(y + 5) % 5]
    for (let i = 0; i < 2 * w; i++)
      line[i] = row[i] + row[i + 8] + 4 * (row[i + 2] + row[i + 6]) + 6 * row[i + 4]
    if (y < 2) continue
    const a = window[(y + 1) % 5],
      b = window[(y + 2) % 5],
      c = window[(y + 3) % 5],
      d = window[(y + 4) % 5]
    for (let x = 0, p = 4 * (y - 2) * w; x < w; x++, p += 4) {
      for (let channel = 0; channel < 2; channel++) {
        const i = 2 * x + channel
        const v = a[i] + line[i] + 4 * (b[i] + d[i]) + 6 * c[i]
        data[p + channel] = 128 + v * (127 / 256)
      }
    }
  }
  return data
}

// Oil masks the displacement of the paper tooth. Match the bilinear
// coverage in proof.wgsl. Interpolate vertically once per column, and
// clamp the ends so a horizontal sample can straddle either sheet edge.
export function coverageRow(guide: Uint8ClampedArray, w: number, h: number, y: number, row: Float32Array) {
  const iy = Math.floor(y), t = y - iy
  const top = clamp(iy, 0, h - 1) * w
  const bottom = clamp(iy + 1, 0, h - 1) * w
  for (let x = 0; x < w; x++) {
    const a = guide[4 * (top + x) + 3], b = guide[4 * (bottom + x) + 3]
    row[x + 1] = a + (b - a) * t
  }
  row[0] = row[1]
  row[w + 1] = row[w]
}
