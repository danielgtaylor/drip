import test from 'node:test'
import assert from 'node:assert/strict'
import { Stroke } from '../src/brush.ts'
import { contactWidth, footprintLabel } from '../src/footprint.ts'
import { type Brush, defaultBrush } from '../src/materials.ts'
import { Layer, offset, OIL } from '../src/paint.ts'

test('predicted width follows a tube line and spans the gaps in a dry tuft', () => {
  for (const shape of ['tube', 'dry'] as const) {
    const brush: Brush = { ...defaultBrush, medium: 'oil', shape, size: shape === 'tube' ? 45 : 125 }
    for (const pressure of [.3, .65, .9, 1]) {
      const layer = new Layer(200, 180)
      const stroke = new Stroke(layer, brush, 'paint', 'cold', 1702)
      stroke.to({ x: 40, y: 90, pressure })
      stroke.to({ x: 150, y: 90, pressure })
      stroke.finish()
      const rows = []
      for (let y = 0; y < layer.height; y++)
        if ((layer.at(100, y)?.data[offset(100, y) + OIL] ?? 0) > 0) rows.push(y)
      const span = rows.at(-1)! - rows[0] + 1
      assert.ok(Math.abs(span - contactWidth(brush, 'paint', pressure)) <= (shape === 'tube' ? 1 : 6))
      if (shape === 'dry') assert.ok(rows.length < span)
    }
  }
})

test('zoom scales the splatter cluster estimate, independent of the minimum cursor size', () => {
  const brush: Brush = { ...defaultBrush, medium: 'oil', shape: 'spray', size: 220 }
  assert.equal(footprintLabel(brush, 'paint', .9, .56), 'Cluster ≈112 px on screen')
  assert.equal(footprintLabel(brush, 'paint', .9, 1), 'Cluster ≈200 px on screen')
  assert.equal(footprintLabel({ ...brush, size: 1 }, 'paint', .9, .25), 'Cluster <1 px on screen')
})

test('rigger and round estimates match initial stroke contact across brush versions', () => {
  const oil: Brush = { ...defaultBrush, medium: 'oil' }
  const tips: Brush[] = [
    { ...defaultBrush, shape: 'rigger', size: 7 },
    defaultBrush,
    oil,
    { ...oil, bristles: undefined },
    { ...oil, bristles: undefined, pickup: undefined },
    { ...oil, pickup: undefined },
  ]
  for (const brush of tips) {
    const stroke = new Stroke(new Layer(80, 80), brush, 'paint', 'cold', 1702)
    for (const pressure of [.05, .1, .65, 1])
      assert.equal(contactWidth(brush, 'paint', pressure), 2 * stroke.radius(pressure))
  }
})

test('knife width follows pressure and zoom without applying the tube reduction to the blade', () => {
  const brush: Brush = { ...defaultBrush, medium: 'oil', shape: 'knife', size: 100 }
  assert.equal(contactWidth(brush, 'paint', 1), 100)
  assert.equal(footprintLabel(brush, 'paint', .5, 2), 'Blade ≈109 px on screen')
  assert.equal(contactWidth({ ...brush, size: 1 }, 'paint', .05), 2.3)
  assert.equal(contactWidth(brush, 'smudge', .5), 2 * new Stroke(
    new Layer(80, 80), brush, 'smudge', 'cold', 1702,
  ).radius(.5))
})
