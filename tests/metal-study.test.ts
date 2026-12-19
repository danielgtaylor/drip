import test from 'node:test'
import assert from 'node:assert/strict'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, defaultLight, type Medium } from '../src/materials.ts'
import { Layer, N, offset } from '../src/paint.ts'
import { renderTile } from '../src/render.ts'

// Isolate the reflection from cast shadows and relief. Sample a strip
// across five tiles, keeping the same paint as the lamp moves.
function swatch(color: string, medium: Medium = 'oil', polish = 100) {
  const layer = new Layer(320, 64)
  const stroke = new Stroke(layer, {
    ...defaultBrush, color, medium, metallic: true, polish, size: 66,
    shape: medium === 'oil' ? 'knife' : 'round', water: 73, load: 94,
  }, 'paint', 'cold', 340)
  stroke.to({ x: 4, y: 32, pressure: 1 })
  stroke.to({ x: 316, y: 32, pressure: 1 })
  stroke.finish()
  if (medium === 'watercolor') layer.dry()
  return (x: number, y: number, reflection = 100) => {
    const pixels = new Uint8ClampedArray(N * 4)
    const row: number[][] = [[], [], []]
    const light = { ...defaultLight, x, y, reflection, depth: 0, shadow: 0 }
    for (let k = 0; k < layer.cols; k++) {
      renderTile(layer, layer.tiles.get(k)!, 'cold', light, pixels)
      for (let i = 0; i < 64; i++)
        for (let c = 0; c < 3; c++) row[c].push(pixels[(offset(i, 32) >> 1) + c])
    }
    return row
  }
}

const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length

test('an overhead studio highlight preserves the hue of ruby and orange gold', () => {
  for (const [color, low, mid] of [['#de005c', 1, 2], ['#ffae08', 2, 1]] as const) {
    const scan = swatch(color)
    const center = (row: number[][]) => row.map((v) => mean(v.slice(152, 168)))
    const matte = center(scan(0, 0, 0))
    const lit = center(scan(0, 0))
    // Both pigments have red as the brightest channel. The position of
    // the middle channel within the RGB range sets the hue in this sector.
    const hue = (v: number[]) => (v[mid] - v[low]) / (v[0] - v[low])
    assert.ok(lit[low] > matte[low] + 45)
    assert.ok(lit[0] > lit[low] + 75)
    assert.ok(Math.abs(hue(lit) - hue(matte)) < 0.1)
  }
})

test('a broad studio reflection on polished oil breaks into flecks on cold press', () => {
  const gold = '#deb153'
  const lamp = (scan: ReturnType<typeof swatch>) => scan(-0.344, -0.4, 73)[1].slice(20, -20)
  const polished = lamp(swatch(gold))
  const satin = lamp(swatch(gold, 'oil', 5))
  const mica = swatch(gold, 'watercolor')
  const before = lamp(mica)
  const contrast = (v: number[]) => {
    const bands = Array.from({ length: v.length / 20 }, (_, i) => mean(v.slice(20 * i, 20 * i + 20)))
    return Math.max(...bands) - Math.min(...bands)
  }
  const variation = (v: number[]) => mean(v.slice(1).map((x, i) => Math.abs(x - v[i])))
  assert.ok(contrast(polished) > contrast(satin) + 40)
  assert.ok(variation(before) > variation(polished) + 5)
  assert.notDeepEqual(mica(0.34, -0.56, 73)[1].slice(20, -20), before)
  assert.deepEqual(lamp(mica), before)
})
