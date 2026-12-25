import { clamp, hexColor, randomSource, type Brush, type Residue } from './materials.ts'

// Bend is signed curvature times brush radius. When the pivot enters
// the tuft, the inner hairs fold into rings. Let them slip instead,
// easing toward a bend radius just over twice the tip radius.
export function tipBend(bend: number, round: boolean) {
  if (!round) return clamp(bend, -1.15, 1.15)
  const excess = Math.abs(bend) - 0.36
  if (excess <= 0) return bend
  return Math.sign(bend) * (0.36 + excess / (1 + 8 * excess))
}

export function hairCount(brush: Brush) {
  return clamp(brush.size * (brush.shape === 'dry' ? 0.64 : 1.24), 6, 253)
}

// sweepOil maps the normalized width of the tip to this many pigment samples.
export function tuftCount(brush: Brush) {
  return Math.ceil(hairCount(brush) * 1.98)
}

// Keep the stroke log small. Only a nonuniform load needs a profile, and
// 64 bands survive a change of diameter without saving the whole live tip.
const maxBands = 64
const units = [45, 45, 45, 255] // Optical density up to log(255), then flake fraction.

// A uniform load can retain a tiny unrounded fraction for many strokes.
// Use one stored band level as the cutoff for labels, never for mixing.
export function hasVisibleFlakes(bands: readonly { metal: number; amount?: number }[]) {
  return bands.some(b => b.metal * (b.amount ?? 1) >= 1 / units[3])
}

// Display what's on the tip before any fresh palette paint is added.
// The tube and dot tools take only the mean, even after a streaked brush.
export function residueProfile(tip: Residue, shape: Brush['shape']) {
  const meanOnly = shape === 'tube' || shape === 'spray' || shape === 'stipple'
  const bands = meanOnly || tip.length <= 4 ? 0 : tip.length / 4 - 1
  return Array.from({ length: bands || 1 }, (_, i) => {
    const channel = (k: number) => bands ? tip[4 + 4 * i + k] / units[k] : tip[k] ?? 0
    const light = (k: number) => 255 * Math.exp(-Math.max(0, channel(k)))
    return { color: hexColor(light(0), light(1), light(2)), metal: channel(3) }
  })
}

export function validResidue(tip: Residue) {
  if (!Array.isArray(tip) || tip.length < 3 || tip.length > 4 + maxBands * 4) return false
  if (tip.length > 3 && (tip.length % 4 || tip[3]! < 0 || tip[3]! > 1)) return false
  return tip.every((v, i) => i < 4 ? Number.isFinite(v) : Number.isInteger(v) && v >= 0 && v <= 255)
}

export function liftTufts(tufts: Float32Array, count: number): Residue {
  const n = Math.min(maxBands, count)
  const tip: Residue = [0, 0, 0, 0]
  let varied = false
  for (let b = 0; b < n; b++) {
    const lo = Math.floor(b * count / n), hi = Math.floor((b + 1) * count / n)
    for (let k = 0; k < 4; k++) {
      let sum = 0
      for (let i = lo; i < hi; i++) sum += tufts[i * 4 + k]
      tip[k] += sum / count
      const value = Math.round(clamp(sum / (hi - lo) * units[k], 0, 255))
      if (b && value !== tip[4 + k]) varied = true
      tip.push(value)
    }
  }
  tip[3] = clamp(tip[3])
  if (!varied) tip.length = 4
  return tip
}

export function stainTufts(tufts: Float32Array, count: number, tip: Residue) {
  const n = tip.length / 4 - 1
  for (let i = 0; i < Math.min(tufts.length / 4, count + 4); i++) {
    const pos = n > 0 ? clamp((i + 0.5) * n / count - 0.5, 0, n - 1) : 0
    const lo = Math.floor(pos), hi = Math.min(lo + 1, n - 1)
    for (let k = 0; k < 4; k++) {
      let color = tip[k] ?? 0
      if (n > 0) {
        const a = tip[4 + lo * 4 + k], b = tip[4 + hi * 4 + k]
        color = (a + (b - a) * (pos - lo)) / units[k]
      }
      const j = i * 4 + k
      tufts[j] += (color - tufts[j]) * 0.48
    }
  }
}

// In brush coordinates, cache the minimum pressure needed for a hair to
// touch. A tuft reaches furthest at its centre. Its neighbours may overlap,
// and each has a slightly different crown, length and spread. A stable
// cross-section keeps individual gaps open along a curve and across tiles.
export function bristleTip(size: number, density: number, seed: number, round = false) {
  const rand = randomSource(seed ^ 0x31d1)
  const tip = new Float32Array(1025).fill(2)
  const full = density * 0.01
  // The round brush splays in larger bundles. Its central point stays
  // together as the pressure falls and the shorter hairs leave the sheet.
  const count = round
    ? clamp(Math.round(size ** 0.8 * (0.1 + 0.21 * full)), 3, 32)
    : clamp(Math.round(size * (0.042 + 0.3 * full ** 1.5)), 3, 92)
  const pitch = 1024 / count
  for (let k = 0; k < count; k++) {
    const center = (k + 0.5 + (rand() - 0.5) * (round ? 0.62 : 0.89 - 0.48 * full)) * pitch
    const lift = 0.035 + rand() ** 2 * (0.51 - 0.29 * full)
    const variation = (rand() - 0.5) * (round ? 0.83 : 1.3 - 0.7 * full)
    const width = Math.max(710 / size, pitch * ((round ? 0.23 : 0.155) + 0.72 * full) * (1 + variation))
    const end = Math.min(1024, center + width * 1.4)
    for (let j = Math.max(0, Math.ceil(center - width * 1.4)); j <= end; j++) {
      const x = (j - center) / width
      tip[j] = Math.min(tip[j], lift + 0.67 * x * x)
    }
  }
  if (round) {
    const width = Math.max(1280 / size, pitch * 0.48)
    for (let i = 0; i <= 1024; ++i) tip[i] = Math.min(tip[i], 0.71 * ((i - 512) / width) ** 2)
  }
  return tip
}

// Released hairs spring back together over a few more contacts.
export function spread(pressure: number) {
  return Math.min(pressure * 2.7, 0.24 + 0.76 * Math.sqrt(pressure))
}
