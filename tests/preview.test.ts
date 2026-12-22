import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { defaultBrush, defaultLight, pigment, type Brush } from '../src/materials.ts'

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
