import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Deferred } from '../src/deferred.ts'
import { defaultBrush, defaultLight, paints, pigment, type Brush } from '../src/materials.ts'
import { hasVisibleFlakes, liftTufts, residueProfile } from '../src/bristles.ts'
import { Stroke } from '../src/brush.ts'
import { B, Layer, M, METAL, OIL, R, STRIDE } from '../src/paint.ts'
import { loadProfile } from '../src/pickup.ts'

test('metallic labels ignore traces without rounding away carried flakes', () => {
  const trace = residueProfile([1, 2, 0, 1e-8], 'tube')
  assert.equal(hasVisibleFlakes(trace), false)
  assert.equal(trace[0].metal, 1e-8)
  assert.equal(hasVisibleFlakes([{ metal: 1, amount: 0 }]), false)
  assert.equal(hasVisibleFlakes([{ metal: 0 }, { metal: 1 / 255 }]), true)
})

// A canvas whose data URL is a digest of the pixels put into it. Count
// canvases to see whether a swatch was drawn again or came from the cache.
let canvases = 0
function canvas() {
  canvases++
  const hash = createHash('sha256')
  const ctx = {
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData(image: { data: Uint8ClampedArray }, ...at: number[]) {
      hash.update(JSON.stringify(at))
      hash.update(image.data)
    },
    drawImage() {},
    fillRect() {},
    createPattern: () => ({}),
  }
  return { width: 0, height: 0, getContext: () => ctx, toDataURL: () => 'data:' + hash.copy().digest('hex') }
}
async function withCanvas(run: () => Promise<void>) {
  const keys = ['document', 'ImageData'] as const
  const original = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k))
  try {
    Object.assign(globalThis, {
      document: { createElement: canvas },
      ImageData: class {
        data: unknown
        constructor(d: unknown) {
          this.data = d
        }
      },
    })
    await run()
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) Object.defineProperty(globalThis, k, original[i]!)
      else Reflect.deleteProperty(globalThis, k)
    })
  }
}

const oil: Brush = { ...defaultBrush, medium: 'oil', shape: 'flat', metallic: true }
const low = { ...defaultLight, x: -0.8, y: 0.3, shadow: 80 }

// A tip with equal amounts of metallic ochre and plain ultramarine.
const streak = liftTufts(new Float32Array([...pigment('#e59a28'), 1, ...pigment('#2855b9'), 0]), 2)

test('trying palette colors preserves the Ultramarine tip for the next real stroke', () =>
  withCanvas(async () => {
    const { compareRinse } = await import('../src/swatches.ts')
    const paint = (brush: Brush, stain?: Stroke['residue']) => {
      const stroke = new Stroke(new Layer(192, 112), brush, 'paint', 'cold', 1702, stain)
      stroke.to({ x: 42, y: 56, pressure: .8 })
      stroke.to({ x: 145, y: 56, pressure: .8 })
      stroke.finish()
      return stroke
    }
    const blue = { ...defaultBrush, color: '#2855b9', dirty: true }
    const red = { ...blue, color: '#e84129' }
    const tip = paint(blue).residue
    assert.ok(tip)
    const saved = structuredClone(tip)
    const match = compareRinse(blue, defaultLight, 'cold', tip)
    assert.equal(match.current, match.rinsed)
    const mix = compareRinse(red, defaultLight, 'cold', tip)
    assert.notEqual(mix.current, mix.rinsed)
    assert.notEqual(mix.current, match.current)
    assert.deepEqual(compareRinse(blue, defaultLight, 'cold', tip), match)
    assert.deepEqual(tip, saved)
    const next = paint(red, tip).layer.tiles
    assert.deepEqual(next, paint(red, saved).layer.tiles)
    assert.notDeepEqual(next, paint(red).layer.tiles)
  }))

test('metallic bands predict color and flakes across the next stroke at low and high load', () => {
  const bristles = ['round', 'flat', 'filbert', 'fan', 'dry'] as const
  const tips = [
    ...([...bristles, 'wash', 'rigger'] as const).map(shape => ({ ...defaultBrush, shape })),
    ...([...bristles, 'knife', 'tube', 'spray', 'stipple'] as const).map(shape => ({ ...oil, shape })),
  ] satisfies Brush[]
  for (const tip of tips) for (const load of [5, 95]) {
    const brush = { ...tip, load, size: 36, color: '#6f489f', metallic: false }
    const bands = residueProfile(streak, brush.shape)
    const layer = new Layer(256, 128)
    const stroke = new Stroke(layer, brush, 'paint', 'cold', 1702, streak)
    stroke.to({ x: 54, y: 64, pressure: 1 })
    stroke.to({ x: 185, y: 64, pressure: 1 })
    stroke.finish()
    // Compare both halves. Ochre absorbs more blue than red, so its
    // blue-minus-red optical density should be higher on the loaded side.
    const mass = [0, 0], flakes = [0, 0], warmth = [0, 0]
    for (const t of layer.tiles.values()) for (let i = 0; i < t.data.length; i += STRIDE) {
      const half = t.y < 64 ? 0 : 1
      const height = t.data[i + OIL]
      mass[half] += height || t.data[i + M]
      flakes[half] += height ? height * t.oil![(i >> 1) + 3] : t.data[i + METAL]
      warmth[half] += height ? height * (t.oil![(i >> 1) + 2] - t.oil![i >> 1]) : t.data[i + B] - t.data[i + R]
    }
    const [above, below] = flakes.map((f, i) => f / mass[i])
    const contrast = warmth[0] / mass[0] - warmth[1] / mass[1]
    const label = brush.medium + ' ' + brush.shape + ' at ' + load
    if (bands.length === 1) {
      assert.ok(Math.abs(above - bands[0].metal * .48) < 1e-6, label)
      assert.ok(Math.abs(below - above) < 1e-6, label)
      assert.ok(Math.abs(contrast) < 1e-5, label)
    } else {
      assert.ok(bands[0].metal > bands[1].metal && above > 2 * below, label)
      assert.ok(contrast > 0, label)
    }
  }
})

test('comparison preserves the selected split, distinguishes flakes alone and respects Dirty brush', () =>
  withCanvas(async () => {
    const { compareRinse, preview } = await import('../src/swatches.ts')
    for (const brush of [defaultBrush, { ...oil, metallic: false, split: '#ffdc12' }]) {
      const metallic = [...pigment(brush.color), 1] as [number, number, number, number]
      const samples = compareRinse(brush, low, 'cold', metallic)
      assert.notEqual(samples.current, samples.rinsed)
      const rendered = canvases
      assert.deepEqual(compareRinse(brush, low, 'cold', metallic), samples)
      assert.equal(canvases, rendered)
      assert.equal(samples.rinsed, preview(brush.shape, brush.color, brush.medium, brush, low))
      const clean = compareRinse({ ...brush, dirty: false }, low, 'cold', streak)
      assert.equal(clean.current, clean.rinsed)
    }
    for (const shape of ['tube', 'stipple', 'spray'] as const) {
      const brush = { ...oil, shape, metallic: false, color: '#6f489f' }
      const sample = compareRinse(brush, low, 'cold', streak)
      assert.notEqual(sample.current, sample.rinsed)
      assert.deepEqual(sample, compareRinse(brush, low, 'cold', [streak[0], streak[1], streak[2], .5]))
    }
  }))

test('pickup preview spends no live paint and the rinsed tip leaves blank paper', () =>
  withCanvas(async () => {
    const { compareRinse } = await import('../src/swatches.ts')
    const layer = new Layer(128, 64)
    const brush = { ...oil, size: 36, load: 0, dirty: false }
    const paint = (options: Brush) => {
      const s = new Stroke(layer, options, 'paint', 'cold', 1702)
      s.to({ x: 20, y: 32, pressure: 1 })
      s.to({ x: 96, y: 32, pressure: 1 })
      s.finish()
      return s.oilLoad
    }
    paint(oil)
    const load = paint({ ...brush, pickupOnly: true })!
    assert.ok(loadProfile(brush, load).some(b => b.amount > 0 && b.metal > 0))
    const before = load.slice()
    const samples = compareRinse(brush, low, 'cold', streak, load)
    assert.notEqual(samples.current, samples.rinsed)
    assert.equal(samples.rinsed, compareRinse(brush, low, 'cold').current)
    const other = { ...brush, color: '#e84129', split: '#ffdc12', metallic: false }
    assert.deepEqual(samples, compareRinse(other, low, 'cold', undefined, load))
    assert.deepEqual(load, before)
  }))

test('the preview shows carried blue on a yellow brush until rinsed', () =>
  withCanvas(async () => {
    const { preview } = await import('../src/swatches.ts')
    for (const brush of [defaultBrush, oil]) {
      const stroke = (wet: boolean) => preview(brush.shape, '#ffdc12', brush.medium, brush,
        defaultLight, 'cold', undefined, wet ? pigment('#2855b9') : undefined)
      const clean = stroke(false)
      assert.notEqual(stroke(true), clean)
      assert.equal(stroke(false), clean)
    }
  }))

test('a moved lamp re-lights a brush preview exactly as a fresh one', () =>
  withCanvas(async () => {
    const { preview } = await import('../src/swatches.ts')
    const lit = preview('flat', oil.color, 'oil', oil)
    preview('round', '#aa3300', 'watercolor', defaultBrush, low)
    const relit = preview('flat', oil.color, 'oil', oil, low)
    // A second module instance has empty caches and paints from scratch.
    const fresh = await import('../src/swatches.ts?fresh')
    assert.notEqual(relit, lit)
    assert.equal(relit, fresh.preview('flat', oil.color, 'oil', oil, low))
  }))

test('brush sizes past the preview footprint share one preview', () =>
  withCanvas(async () => {
    const { preview } = await import('../src/swatches.ts')
    const wide = preview('round', '#2855b9', 'watercolor', { ...defaultBrush, size: 200 })
    const before = canvases
    assert.equal(preview('round', '#2855b9', 'watercolor', { ...defaultBrush, size: 350 }), wide)
    assert.equal(canvases, before)
  }))

test('a slider drag through previews keeps the palette dabs and paper icons', () =>
  withCanvas(async () => {
    const { dab, paperIcon, preview } = await import('../src/swatches.ts')
    paperIcon('cold')
    dab('#2855b9')
    for (let size = 6; size < 160; size++) preview('round', '#2855b9', 'watercolor', { ...defaultBrush, size })
    const before = canvases
    paperIcon('cold')
    dab('#2855b9')
    assert.equal(canvases, before)
  }))

test('dragging through 200 mixed colors rebuilds no palette dab and keeps few of the mixes', () =>
  withCanvas(async () => {
    const { dab, hasDab } = await import('../src/swatches.ts')
    const palette = paints.map(([, color]) => dab(color))
    const mix = (i: number) => '#10' + (0x1000 + i * 7).toString(16)
    for (let i = 0; i < 200; i++) dab(mix(i))
    const before = canvases
    assert.deepEqual(paints.map(([, color]) => dab(color)), palette)
    assert.equal(canvases, before)
    assert.equal(Array.from({ length: 200 }, (_, i) => hasDab(mix(i))).filter(Boolean).length, 16)
    assert.ok(hasDab(mix(199)))
  }))

test('a hidden preview is never drawn, and a visible one waits for the stroke and draws once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let draws = 0, drawing = false
  const preview = new Deferred(() => draws++, () => drawing, 100)
  for (let i = 0; i < 12; i++) preview.request()
  t.mock.timers.tick(1000)
  assert.equal(draws, 0)
  preview.show(true)
  assert.equal(draws, 1)
  // Rapid changes share one redraw, held back until the pen lifts.
  drawing = true
  for (let i = 0; i < 12; i++) preview.request()
  t.mock.timers.tick(1000)
  assert.equal(draws, 1)
  drawing = false
  t.mock.timers.tick(100)
  assert.equal(draws, 2)
  t.mock.timers.tick(1000)
  assert.equal(draws, 2)
  preview.request()
  preview.show(false)
  t.mock.timers.tick(1000)
  assert.equal(draws, 2)
  preview.cancel()
  preview.show(true)
  assert.equal(draws, 2)
})
