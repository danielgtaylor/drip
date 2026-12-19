import assert from 'node:assert/strict'
import test from 'node:test'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, index, texture, type Paper } from '../src/materials.ts'
import { BOUND, M, W, Layer, offset } from '../src/paint.ts'

// Compare only the center of the footprint, so a wider stroke alone
// cannot account for filling in the low parts of the paper.
function contact(paper: Paper, pressure: number, water = 0) {
  const relief = texture(paper)
  let blank = 0, lines = 0, crests = 0, hollows = 0, high = 0, low = 0
  const brush = { ...defaultBrush, shape: 'dry' as const, size: 86, water }
  for (let seed = 1; seed <= 4; seed++) {
    const layer = new Layer(320, 128)
    const pen = new Stroke(layer, brush, 'paint', paper, seed)
    pen.to({ x: 40, y: 64, pressure })
    pen.to({ x: 280, y: 64, pressure })
    pen.finish()
    for (let y = 56; y < 72; y++) {
      let continuous = true
      for (let x = 80; x < 240; x++) {
        const data = layer.at(x, y)!.data
        const i = offset(x, y)
        const m = data[i + M]
        if (!water) {
          assert.equal(data[i + W], 0)
          assert.equal(data[i + BOUND], m)
        }
        if (m === 0) blank++
        if (m < 0.03) continuous = false
        const height = relief[index(x, y)]
        if (height > 0.25) {
          crests += m
          high++
        } else if (height < -0.25) {
          hollows += m
          low++
        }
      }
      if (continuous) lines++
    }
  }
  return { gaps: blank / (4 * 16 * 160), lines, high: crests / high, low: hollows / low }
}

test('dry bristles catch the high fibers and press deeper into the same grain', () => {
  for (const paper of ['linen', 'cold'] as const) {
    const light = contact(paper, 0.2)
    const firm = contact(paper, 0.9)
    assert.ok(light.gaps > 0.3 && light.gaps < 0.7)
    assert.ok(light.lines < 4, 'light contact should break up along the stroke')
    assert.ok(light.high > 3 * light.low)
    assert.ok(firm.gaps < light.gaps * 0.5)
    assert.ok(firm.low > 4 * light.low)
  }
})

test('water or a smoother paper helps the same dry tip reach the hollows', () => {
  const dry = contact('rough', 0.45)
  const damp = contact('rough', 0.45, 65)
  const smooth = contact('hot', 0.45)
  assert.ok(damp.gaps < dry.gaps - 0.08)
  assert.ok(smooth.gaps < dry.gaps - 0.12)
})
