import test from 'node:test'
import assert from 'node:assert/strict'
import { BOUND, Layer, M, STRIDE } from '../src/paint.ts'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, type Brush, type PaintTool } from '../src/materials.ts'

function line(l: Layer, brush: Partial<Brush>, tool: PaintTool, x: number, y: number, endX: number, endY: number,
  seed: number, steps = 1) {
  const pen = new Stroke(l, { ...defaultBrush, ...brush }, tool, 'cold', seed)
  for (let i = 0; i <= steps; i++)
    pen.to({ x: x + ((endX - x) * i) / steps, y: y + ((endY - y) * i) / steps, pressure: 1 })
  pen.finish()
}

// All pigment mass: the film, plus the stain and intercoat sealed under
// the oil (five channels per pixel, mass first). Count the cells that
// are not finite, hold negative mass or bind more than they hold.
function inventory(l: Layer) {
  let total = 0,
    sealed = 0,
    broken = 0
  for (const t of l.tiles.values()) {
    const a = t.data
    for (let i = 0; i < a.length; i += STRIDE) {
      let ok = a[i + M] >= 0 && (a[i + BOUND] === -1 || a[i + BOUND] <= a[i + M] + 1e-5)
      for (let k = 0; k < STRIDE; k++) ok &&= Number.isFinite(a[i + k])
      if (!ok) broken++
      total += a[i + M]
    }
    for (const r of [t.stain, t.intercoat])
      for (let j = 0; r && j < r.length; j += 5) {
        if (!r.subarray(j, j + 5).every(Number.isFinite)) broken++
        total += r[j]
        sealed += r[j]
      }
    for (const a of [t.oil, t.ground]) if (a && !a.every(Number.isFinite)) broken++
  }
  return { total, sealed, broken }
}

test('smudging thin oil off a dried wash returns its buried stain without creating or losing pigment', () => {
  // Ripple, and older recordings without a smear setting, move the oil
  // and the film in one pass.
  for (const shape of ['flat', 'knife'] as const)
    for (const smear of ['ripple', undefined] as const) {
      const l = new Layer(128, 128)
      line(l, {}, 'paint', 20, 50, 108, 50, 3205)
      line(l, {}, 'paint', 20, 78, 108, 78, 3206)
      l.dry()
      line(l, { medium: 'oil', shape: 'flat' }, 'paint', 24, 64, 104, 64, 3207)
      const before = inventory(l)
      assert.ok(before.sealed > 0)
      assert.equal(before.broken, 0)
      line(l, { medium: 'oil', shape, smear }, 'smudge', 64, 20, 64, 108, 3208, 8)
      const after = inventory(l)
      assert.equal(after.broken, 0, `${shape} ${smear}`)
      assert.ok(Math.abs(after.total - before.total) < before.total * 1e-6, `${shape} ${smear}`)
    }
})

test('a smudge continued on a stroke preview paints what it paints on the layer, and leaves the layer alone', () => {
  const sheet = () => {
    const l = new Layer(192, 192)
    line(l, { size: 90, water: 90 }, 'paint', 10, 60, 180, 70, 3301, 6)
    line(l, { size: 70, water: 40, color: '#d03a20' }, 'paint', 30, 150, 170, 120, 3302, 6)
    line(l, { medium: 'oil', shape: 'flat', size: 60 }, 'paint', 20, 110, 170, 100, 3303, 6)
    return l
  }
  const tiles = (l: Layer) => [...l.tiles].map(([k, t]) => [k, t.data, t.oil, t.ground, t.stain, t.body])
  const path = [[40, 40], [90, 75], [140, 130], [70, 160], [30, 100]]
  for (const brush of [
    {},
    { medium: 'oil', shape: 'flat', target: 'both' },
    { medium: 'oil', shape: 'knife', smear: 'ripple' },
    { medium: 'oil', shape: 'round', target: 'oil', smear: undefined },
    { medium: 'oil', shape: 'knife', smear: undefined, size: 90 },
  ] as Partial<Brush>[]) {
    const direct = sheet(), base = sheet()
    const at = ([x, y]: number[]) => ({ x, y, pressure: 0.9 })
    const one = new Stroke(direct, { ...defaultBrush, size: 60, ...brush }, 'smudge', 'cold', 3304)
    for (const p of path) one.to(at(p))
    one.finish()
    const two = new Stroke(base, { ...defaultBrush, size: 60, ...brush }, 'smudge', 'cold', 3304)
    for (const p of path.slice(0, 2)) two.to(at(p))
    const before = structuredClone(tiles(base))
    const preview = two.preview()
    for (const p of path.slice(2)) preview.to(at(p))
    preview.finish()
    assert.deepEqual(tiles(preview.layer), tiles(direct), JSON.stringify(brush))
    assert.deepEqual(tiles(base), before, JSON.stringify(brush))
  }
})
