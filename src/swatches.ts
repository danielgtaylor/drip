import { canvas } from './studio.ts'
import { Layer } from './paint.ts'
import { Stroke } from './brush.ts'
import { paintChanges } from './render.ts'
import { clamp, defaultBrush, defaultLight, index, noise, paints, paperPixels, papers, pools, rgb, texture } from './materials.ts'
import type { Paper, Medium, Shape, Brush, Light, Residue } from './materials.ts'
import { pickupOnly, type OilLoad } from './pickup.ts'

// The papers and palette are a fixed, short list. Mixed colors come and go
// with every drag, so they only ever compete with each other.
const fixed = new Map<string, string>()
const mixed = new Map<string, string>()
const palette = new Set<string>(paints.map(([, color]) => color))

// Each picture is read back once, as a PNG. Keep its pixels in main memory,
// because fetching them from the GPU takes longer than drawing them.
function picture(width: number, height: number) {
  const c = canvas(width, height)
  return { c, ctx: c.getContext('2d', { willReadFrequently: true })! }
}

export const paperIcon = (id: Paper) =>
  recent(fixed, Infinity, id, () => {
    const { c, ctx } = picture(68, 68)
    const image = new ImageData(paperPixels(id, 68), 68, 68)
    const relief = texture(id)
    for (let y = 0; y < 68; y++)
      for (let x = 0; x < 68; x++) {
        const i = (68 * y + x) * 4
        const shade = (relief[index(x, y)] - relief[index(x + 1, y + 1)]) * (id === 'hot' ? 9 : 47)
        for (let c = 0; c < 3; c++) image.data[i + c] += id === 'charcoal' ? shade * 0.46 : shade - 20
      }
    ctx.putImageData(image, 0, 0)
    return c.toDataURL()
  })

export const hasDab = (color: string) => fixed.has(color) || mixed.has(color)
export const dab = (color: string) =>
  recent(palette.has(color) ? fixed : mixed, palette.has(color) ? Infinity : 16, color, () => {
    const { c, ctx } = picture(96, 96)
    const image = ctx.createImageData(96, 96),
      out = image.data
    const channels = rgb(color)
    const seed = parseInt(color.slice(1, 4), 16)
    const relief = texture('rough')
    for (let y = 0; y < 96; y++)
      for (let x = 0; x < 96; x++) {
        const k = index(x + seed, y + seed),
          j = (y * 96 + x) * 4
        const r = Math.hypot(x - 48, y - 48) / 45 + 0.028 * pools[k] + 0.018 * relief[k]
        const edge = clamp((r - 0.8) * 6)
        const dilute = clamp(
          0.076 +
            pools[k] * 0.095 +
            relief[k] * 0.086 +
            noise[k] * 0.04 +
            (0.09 * (y - 48)) / 48 -
            edge * 0.1,
        )
        for (let i = 0; i < 3; i++)
          out[j + i] = channels[i] * (1 - dilute - 0.09 * edge) + 255 * dilute + noise[k] * 5
        out[j + 3] = 255 * clamp((1.02 - r) * 34)
      }
    ctx.putImageData(image, 0, 0)
    return c.toDataURL()
  })

// Brush previews keep their own caches, least recently used out first.
// A slider drag through many values can't push out the palette dabs.
function recent<T>(store: Map<string, T>, limit: number, key: string, make: () => T) {
  let value = store.get(key)
  if (value === undefined) {
    value = make()
    if (store.size >= limit) store.delete(store.keys().next().value!)
  } else store.delete(key)
  store.set(key, value)
  return value
}
type Painted = { layer: Layer; changed: number[]; margins: Uint16Array; direct: [number, 'film' | 'relief'][] }
// One to two megabytes each, so keep only a few simulated strokes.
const strokes = new Map<string, Painted>()
const images = new Map<string, string>()

function paint(brush: Brush, paper: Paper, load?: OilLoad, residue?: Residue): Painted {
  const layer = new Layer(212, 72)
  const stroke = new Stroke(layer, brush, 'paint', paper, 1702, residue, load)
  if (brush.shape === 'knife') {
    for (let x = 17; x <= 199; x += 2) {
      const u = (x - 17) / 182
      stroke.to({ x, y: 42 - 17 * u - 6 * Math.sin(4 * u), pressure: 0.96 - u ** 3 * 0.72 })
    }
  } else
    for (let x = 9; x < 208; x += 2) {
      const t = (x - 9) / 198
      stroke.to({
        x,
        y: 41 - 11 * Math.sin(t * Math.PI * 2 - 0.52) - 13 * t,
        pressure: clamp(0.11 + Math.sin(Math.PI * t ** 0.78) * 0.88 - t * 0.13),
      })
    }
  stroke.finish()
  return { layer, changed: [...layer.changed], margins: layer.margins.slice(), direct: [...layer.direct] }
}

// Brush previews are actual strokes rendered by the studio. The light
// only enters the shading pass, so a moved lamp re-lights the same stroke.
export function preview(shape: Shape, color: string, medium: Medium, options: Brush = defaultBrush,
  light: Light = defaultLight, paper: Paper = 'cold', load?: OilLoad, residue?: Residue) {
  const size = shape === 'rigger' ? 10 : clamp(40 * Math.sqrt(options.size / 64), 12, 54)
  // Scale the amount on every hair with the footprint of the preview.
  const scale = (size / options.size) ** 2
  const brush = { ...options, shape, medium, color, size }
  const carried = load?.map(v => v * scale)
  // Key on what the stroke receives. Every brush wider than the preview
  // draws the same mark.
  const stain = brush.dirty ? residue : undefined
  const key = JSON.stringify([brush, paper, carried, stain])
  return recent(images, 64, key + JSON.stringify(light), () => {
    const { layer, changed, margins, direct } = recent(strokes, 4, key, () => paint(brush, paper, carried, stain))
    // Repeat the first shading pass exactly: the same tiles, edges and order.
    layer.changed = new Set(changed)
    layer.margins.set(margins)
    layer.direct = new Map(direct)
    layer.shadows.clear()
    const { c, ctx } = picture(212, 72)
    paintChanges(layer, ctx, paper, light)
    ctx.globalCompositeOperation = 'destination-over'
    ctx.fillStyle = 'rgb(' + papers[paper].base.join(',') + ')'
    ctx.fillRect(0, 0, c.width, c.height)
    return c.toDataURL()
  })
}

// Use identical gestures on separate blank sheets. In pickup mode even the
// rinsed sample must stay at zero load, with no palette or placeholder tint.
export function compareRinse(brush: Brush, light: Light, paper: Paper, residue?: Residue, load?: OilLoad) {
  const pickup = pickupOnly(brush)
  const options = pickup ? { ...brush, pickupOnly: true } : brush
  const sample = (held?: OilLoad, stain?: Residue) =>
    preview(brush.shape, brush.color, brush.medium, options, light, paper, held, stain)
  return { current: pickup ? sample(load) : sample(undefined, residue), rinsed: sample() }
}
