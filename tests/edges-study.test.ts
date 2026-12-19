import test from 'node:test'
import assert from 'node:assert/strict'
import { Stroke } from '../src/brush.ts'
import { defaultBrush } from '../src/materials.ts'
import { Layer, N, OIL, offset } from '../src/paint.ts'

test('empty bristles cut directional grooves that vary along a straight pull over level oil', () => {
  // A flat film makes the heights independent of the brush that laid down
  // the bed. Measure across two tile seams, clear of pickup and release.
  function texture(smear: 'bristles' | 'smooth') {
    const layer = new Layer(320, 256)
    for (let y = 0; y < layer.height; y += 64)
      for (let x = 0; x < layer.width; x += 64) {
        const tile = layer.touch(layer.key(x, y))
        tile.oil = new Float32Array(N * 4)
        tile.body = new Uint16Array(N).fill(60)
        for (let i = OIL; i < tile.data.length; i += 8) tile.data[i] = 1
      }
    const stroke = new Stroke(
      layer,
      { ...defaultBrush, medium: 'oil', shape: 'round', size: 86, strength: 90, target: 'oil', smear },
      'smudge',
      'linen',
      229,
    )
    stroke.to({ x: 55, y: 126, pressure: 1 })
    stroke.to({ x: 263, y: 126, pressure: 1 })
    stroke.finish()

    let volume = 0
    for (const tile of layer.tiles.values())
      for (let i = OIL; i < tile.data.length; i += 8) volume += tile.data[i]
    assert.ok(Math.abs(volume - layer.width * layer.height) < 0.01)

    const height = (x: number, y: number) => layer.at(x, y)!.data[offset(x, y) + OIL]
    let along = 0, across = 0
    for (let y = 106; y < 146; y++)
      for (let x = 120; x < 200; x++) {
        const h = height(x, y)
        along += Math.abs(h - height(x + 1, y))
        across += Math.abs(h - height(x, y + 1))
      }
    return { along, across }
  }
  const marks = texture('bristles')
  assert.ok(marks.across > 1.5 * texture('smooth').across)
  assert.ok(marks.across > 2.5 * marks.along && marks.across < 7 * marks.along)
})
