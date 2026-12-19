import test from 'node:test'
import assert from 'node:assert/strict'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, type Brush } from '../src/materials.ts'
import { Layer } from '../src/paint.ts'

test('a flexible knife leaves a continuous lip until texture breaks it up', () => {
  function edgeTravel(texture: number) {
    const layer = new Layer(320, 128)
    const brush: Brush = {
      ...defaultBrush,
      medium: 'oil',
      shape: 'knife',
      blade: 'flex',
      stiffness: 83,
      size: 64,
      load: 80,
      thickness: 91,
      roll: 68,
      texture,
    }
    const stroke = new Stroke(layer, brush, 'paint', 'cold', 449)
    stroke.to({ x: 24, y: 64, pressure: 0.9 })
    stroke.to({ x: 296, y: 64, pressure: 0.9 })
    stroke.finish()

    // Trace the edge of the paint body between the toe and lift.
    // Ignore the thin skirt that spreads into the paper tooth.
    let previous = 0, travel = 0
    for (let x = 56; x < 256; x++) {
      let y = 0
      while (y < 64 && layer.oilAt(x, y) < 0.35) y++
      assert.ok(y < 64)
      if (x > 56) travel += Math.abs(y - previous)
      previous = y
    }
    return travel
  }

  const smooth = edgeTravel(23)
  assert.ok(smooth < 40)
  assert.ok(edgeTravel(76) > 3 * smooth)
})
