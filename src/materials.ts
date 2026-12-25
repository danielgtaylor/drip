export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x))
export type RGB = [number, number, number]
// Three optical densities and optional metal. A streaked tip also records
// a bounded cross-section after the four channels, in brush coordinates.
export type Residue = RGB | [number, number, number, number, ...number[]]
export function rgb(hex: string): RGB {
  const n = parseInt(hex.slice(1), 16)
  return [n >> 16, (n >> 8) & 255, n & 255]
}
export const hexColor = (r: number, g: number, b: number) =>
  '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')

// Optical densities add. Equal amounts of yellow and blue absorb the short
// and long wavelengths respectively, leaving a much greener reflected light.
export const density = Float32Array.from({ length: 256 }, (_, c) => -Math.log(Math.max(1, c) / 255))
export const pigment = (hex: string) => rgb(hex).map((v) => density[v]) as RGB
export const reflectance = Float32Array.from({ length: 8192 }, (_, n) => Math.exp(-n / 1024))
export const reflect = (a: number) => reflectance[Math.min(8191, Math.max(0, (a * 1024) | 0))]

export const paints = [
  ['Lemon Yellow', '#ffdc12'],
  ['Yellow Ochre', '#e59a28'],
  ['Cadmium Orange', '#ff691a'],
  ['Vermilion', '#e84129'],
  ['Carmine', '#bb2445'],
  ['Rose Madder', '#de598a'],
  ['Leaf Green', '#86a13a'],
  ['Sap Green', '#387845'],
  ['Viridian', '#00836c'],
  ['Turquoise', '#0da7b0'],
  ['Cerulean Blue', '#1a8cd2'],
  ['Ultramarine', '#2855b9'],
  ['Indigo', '#233b72'],
  ['Dioxazine Violet', '#6f489f'],
  ['Burnt Sienna', '#ad502e'],
  ['Raw Umber', '#694432'],
  ['Payne’s Gray', '#465565'],
  ['Ivory Black', '#202126'],
] as const
export const metals = [
  ['Antique Gold', '#deb153'],
  ['Champagne', '#e7d4aa'],
  ['Copper', '#ce804e'],
  ['Rose Gold', '#cf9485'],
  ['Silver', '#b7c1cf'],
  ['Graphite', '#565961'],
] as const

export const papers = {
  cold: { name: 'Cold press', base: [252, 251, 247], depth: 0.72, absorb: 1, spread: 1, tooth: 0.8 },
  hot: { name: 'Hot press', base: [255, 254, 251], depth: 0.21, absorb: 0.66, spread: 1.25, tooth: 0.24 },
  rough: { name: 'Rough cotton', base: [249, 246, 235], depth: 1.26, absorb: 1.32, spread: 0.8, tooth: 1.28 },
  linen: { name: 'Linen canvas', base: [241, 236, 223], depth: 1.05, absorb: 0.53, spread: 0.72, tooth: 1 },
  raw: { name: 'Raw linen', base: [174, 154, 130], depth: 1.16, absorb: 0.68, spread: 0.76, tooth: 1.12 },
  kraft: { name: 'Kraft paper', base: [212, 180, 143], depth: 0.9, absorb: 1.6, spread: 0.95, tooth: 0.9 },
  charcoal: { name: 'Black cotton', base: [31, 31, 35], depth: 0.67, absorb: 0.88, spread: 0.8, tooth: 0.96 },
}
export type Paper = keyof typeof papers
export const brushes = {
  round: 'Round',
  rigger: 'Rigger',
  flat: 'Flat',
  wash: 'Mop',
  filbert: 'Filbert',
  fan: 'Fan',
  dry: 'Dry bristle',
  knife: 'Palette knife',
  stipple: 'Stipple',
  tube: 'Paint tube',
  spray: 'Splatter',
}
export const blades = {
  round: 'Rounded',
  diamond: 'Diamond',
  square: 'Straight',
  flex: 'Flexible',
  comb: 'Serrated',
}
export const hasBristles = (shape: Shape) =>
  shape === 'round' || shape === 'flat' || shape === 'filbert' || shape === 'dry' || shape === 'fan'
export type Blade = keyof typeof blades
export const smears = { bristles: 'Bristles', smooth: 'Smooth', ripple: 'Ripple' } as const
export type Smear = keyof typeof smears
export const consistencies = {
  soft: { name: 'Soft oil', stiffness: 14, thickness: 36, texture: 16 },
  heavy: { name: 'Heavy body', stiffness: 48, thickness: 65, texture: 25 },
  impasto: { name: 'Impasto', stiffness: 72, thickness: 75, texture: 24 },
  paste: { name: 'Modeling paste', stiffness: 94, thickness: 100, texture: 21 },
  coarse: { name: 'Coarse paste', stiffness: 97, thickness: 100, texture: 86 },
}
export type Shape = keyof typeof brushes
export type PaintTool = 'paint' | 'mask' | 'wet' | 'lift' | 'dry' | 'blow' | 'smudge' | 'erase'
export type Tool = PaintTool | 'sample' | 'pan'
export type Medium = 'watercolor' | 'oil'
export type Brush = {
  medium: Medium
  shape: Shape
  color: string
  size: number
  water: number
  load: number
  thickness: number
  metallic: boolean
  flakes?: number
  polish?: number
  dirty: boolean
  smooth: number
  strength?: number
  // Older projects recorded the smudge strength even on full-power tools.
  power?: number
  granulation?: number
  grainDensity?: number
  texture?: number
  pickup?: number
  // Unmarked zero-load recordings used the ordinary wet drag brush.
  pickupOnly?: boolean
  drag?: number
  target?: 'both' | 'wash' | 'oil'
  limited?: boolean
  // Absent in earlier recordings, which use the original tip profile.
  bristles?: number
  // Pre-impasto recordings have no stiffness and use the original brush.
  stiffness?: number
  blade?: Blade
  roll?: number
  angle?: number
  lift?: number
  split?: string
  balance?: number
  scrape?: boolean
  // Record the contact model so that older stroke logs replay unchanged.
  smear?: Smear
  // v2 introduced the round pressure profile. v3 keeps oil pickup local.
  contactVersion?: 2 | 3
}
// Interpolate gently from a clean brush to the old mid-range traction.
export function wetDrag(brush: Brush) {
  if (brush.drag !== undefined) return brush.drag
  const pickup = (brush.pickup ?? 24) / 100
  return Math.round((400 * pickup) / (1 + 3 * pickup))
}

export const defaultBrush: Brush = {
  medium: 'watercolor',
  shape: 'round',
  color: '#2855b9',
  size: 64,
  water: 80,
  load: 80,
  thickness: 75,
  metallic: false,
  flakes: 100,
  polish: 100,
  dirty: true,
  contactVersion: 3,
  smooth: 0,
  strength: 72,
  granulation: 52,
  grainDensity: 58,
  texture: 24,
  pickup: 24,
  limited: false,
  bristles: 73,
  stiffness: 72,
  blade: 'round',
  roll: 36,
  angle: 0,
  lift: 74,
  balance: 32,
  smear: 'bristles',
}
export type Point = { x: number; y: number; pressure: number; tiltX?: number; tiltY?: number }
export type Vec = { x: number; y: number }
export const defaultTiltDegrees = 10
export const defaultWater = {
  diffusion: 50,
  edge: 50,
  drying: 50,
  drips: true,
  dripSize: 50,
  dripLength: 50,
}
export type Water = typeof defaultWater
export const environments = { studio: 'Studio', window: 'Window', dusk: 'Dusk' }
export type Environment = keyof typeof environments
export type Light = Vec & {
  reflection: number
  shadow: number
  depth?: number
  environment?: Environment
  polish?: number
}
export const defaultLight: Light = {
  x: -0.54,
  y: -0.6,
  reflection: 56,
  shadow: 55,
  depth: 50,
  environment: 'studio',
  polish: 68,
}

export function randomSource(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) | 0
    return (seed >>> 0) / 4294967296
  }
}

// Seamless paper relief. The solver and the visible sheet sample the same
// peaks, channels and fibers. Generate once regardless of document dimensions.
export const SIDE = 512
export const index = (x: number, y: number) => ((y & 511) << 9) | (x & 511)
function field(step: number, salt: number) {
  const rand = randomSource(salt)
  const b = new Float32Array(SIDE * SIDE)
  for (let i = 0; i < b.length; i++) b[i] = rand() * 2 - 1
  if (step === 1) return b
  // Blend the four corners of each cell. Read them once per cell, because
  // these maps are built while the app starts.
  const a = new Float32Array(SIDE * SIDE)
  for (let t = 0; t < SIDE; t += step)
    for (let l = 0; l < SIDE; l += step) {
      const nw = b[index(l, t)], ne = b[index(l + step, t)]
      const sw = b[index(l, t + step)], se = b[index(l + step, t + step)]
      for (let v = 0; v < step; v++)
        for (let u = 0, i = index(l, t + v); u < step; u++, i++) {
          const p = nw * (step - u) + ne * u
          const q = sw * (step - u) + se * u
          a[i] = (p * (step - v) + q * v) / (step * step)
        }
    }
  return a
}
export const noise = field(1, 34)
export const pools = field(16, 160)
const clumps = field(4, 954)
export const fibers = field(2, 841)
// Paste breaks into aggregates over several grains of paper. Each brush
// samples this seamless field at a different offset.
let paste: Float32Array | undefined
export function pasteRelief() {
  if (!paste) {
    paste = field(8, 1745)
    for (let i = 0; i < paste.length; i++) paste[i] = 0.62 * paste[i] + 0.45 * clumps[i] + 0.2 * fibers[i]
  }
  return paste
}
const cache = new Map<Paper, Float32Array>()
export function texture(id: Paper) {
  if (cache.has(id)) return cache.get(id)!
  const relief = new Float32Array(noise.length)
  for (let i = 0; i < relief.length; i++) {
    const x = i & 511,
      y = i >> 9
    let h = noise[i] * 0.35 + fibers[i] * 0.45 + clumps[i] * 0.65 + pools[i] * 0.22
    if (id === 'linen' || id === 'raw') {
      const warp = Math.sin((x * Math.PI) / 2 + pools[i] * 0.45)
      const weft = Math.sin((y * Math.PI) / 2 + clumps[i] * 0.25)
      h = h * 0.35 + 0.48 * (warp + weft) + Math.sin((x * Math.PI) / 4) * Math.sin((y * Math.PI) / 4) * 0.45
    }
    if (id === 'rough') h += pools[i] * 0.7
    if (id === 'kraft') h = 0.6 * h + 0.5 * noise[i] + 0.25 * noise[index(x >> 2, y)]
    if (id === 'charcoal') {
      // Laid lines run through the softer cotton fibres.
      const rib = Math.sin(y * Math.PI * 0.25 + pools[i] * 0.75)
      h = 0.64 * h + 0.26 * rib + 0.23 * noise[index(x >> 2, y)]
    }
    relief[i] = h
  }
  cache.set(id, relief)
  return relief
}

// The top left corner of the sheet. By default, one full repeat.
export function paperPixels(id: Paper, side = SIDE) {
  const relief = texture(id),
    { depth, base } = papers[id]
  const out = new Uint8ClampedArray(side * side * 4)
  for (let y = 0, j = 0; y < side; y++)
    for (let x = 0; x < side; x++, j += 4) {
      const i = index(x, y)
      const slope = relief[index(x + 1, y + 1)] - relief[index(x - 1, y - 1)]
      const brightness = (relief[i] * 6 + slope * 10 + noise[i] * 4 - 1.5) * depth
      for (let c = 0; c < 3; c++) out[j + c] = base[c] + brightness
      out[j + 3] = 255
    }
  return out
}
