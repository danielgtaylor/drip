import test from 'node:test'
import assert from 'node:assert/strict'
import { Layer, N, offset, OIL } from '../src/paint.ts'
import { coverageRow, paintGuide } from '../src/printPaint.ts'

test('a groove keeps its direction and strength all the way to both print edges', () => {
  for (const width of [1, 8, 65]) {
    const layer = new Layer(width, 8)
    for (let y = 0; y < layer.height; y++) {
      for (let x = 0; x < width; x++) {
        const tile = layer.at(x, y) ?? layer.touch(layer.key(x, y))
        tile.oil ??= new Float32Array(4 * N)
        tile.data[offset(x, y) + OIL] = y + 1
      }
    }
    const guide = paintGuide(layer)
    for (let x = 0; x < width; x++) {
      const i = (width * 4 + x) * 4
      assert.ok(guide[i] < 4)
      assert.equal(guide[i + 1], 128)
    }
  }
})

test('print coverage interpolates only the oil channel and extends the edges', () => {
  const guide = new Uint8ClampedArray(16).fill(255)
  for (const [i, value] of [0, 100, 80, 200].entries()) guide[4 * i + 3] = value
  const row = new Float32Array(4)
  coverageRow(guide, 2, 2, -0.375, row)
  assert.deepEqual([...row], [0, 0, 100, 100])
  coverageRow(guide, 2, 2, 0.25, row)
  assert.deepEqual([...row], [20, 20, 125, 125])
  coverageRow(guide, 2, 2, 1.375, row)
  assert.deepEqual([...row], [80, 80, 200, 200])
})
