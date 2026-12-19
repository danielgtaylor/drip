import test from 'node:test'
import assert from 'node:assert/strict'
import { BOUND, Layer, M, MASK, STRIDE, W, offset } from '../src/paint.ts'
import { Stroke } from '../src/brush.ts'
import { displace, Wake } from '../src/oil.ts'
import { defaultBrush, type Brush, type PaintTool } from '../src/materials.ts'

function line(l: Layer, brush: Partial<Brush>, tool: PaintTool, x: number, y: number, endX: number, endY: number,
  seed: number) {
  const pen = new Stroke(l, { ...defaultBrush, ...brush }, tool, 'cold', seed)
  const steps = Math.ceil(Math.hypot(endX - x, endY - y) / 6)
  for (let i = 0; i <= steps; i++)
    pen.to({ x: x + ((endX - x) * i) / steps, y: y + ((endY - y) * i) / steps, pressure: 0.9 })
  pen.finish()
}

// Film and sealed pigment mass, cells that are not finite or hold negative
// mass, and resist cells that changed or took on water.
function inventory(l: Layer, sealed: Set<string>) {
  let total = 0,
    broken = 0,
    breached = 0
  for (const [key, t] of l.tiles) {
    const a = t.data
    for (let i = 0; i < a.length; i += STRIDE) {
      let ok = a[i + M] >= 0
      for (let k = 0; k < STRIDE; k++) ok &&= Number.isFinite(a[i + k])
      if (!ok) broken++
      if (sealed.has(key + ':' + i) && (a[i + BOUND] !== MASK || a[i + W] !== 0)) breached++
      total += a[i + M]
    }
    for (const r of [t.stain, t.intercoat])
      for (let j = 0; r && j < r.length; j += 5) {
        if (!r.subarray(j, j + 5).every(Number.isFinite)) broken++
        total += r[j]
      }
    for (const a of [t.oil, t.ground]) if (a && !a.every(Number.isFinite)) broken++
  }
  return { total, broken, breached }
}

test('an oil wake that reaches masking fluid keeps the resist dry and finite and conserves pigment', () => {
  // The UI refuses oil on a masked layer. Old or edited logs can still do it.
  const l = new Layer(320, 256)
  line(l, { size: 80, water: 95, load: 80 }, 'paint', 30, 128, 150, 128, 7)
  line(l, { size: 60 }, 'mask', 190, 70, 190, 186, 8)
  const sealed = new Set<string>()
  for (const [key, t] of l.tiles)
    for (let i = 0; i < t.data.length; i += STRIDE) if (t.data[i + BOUND] < 0) sealed.add(key + ':' + i)
  assert.ok(sealed.size > 1000)
  const before = inventory(l, sealed)
  for (let pass = 0; pass < 4; pass++)
    line(l, { medium: 'oil', shape: pass % 2 ? 'knife' : 'flat', size: 80, load: 80 }, 'paint',
      40, 120 + pass * 4, 280, 124 + pass * 4, 11 + pass)
  const painted = inventory(l, sealed)
  assert.equal(painted.broken, 0)
  assert.equal(painted.breached, 0)
  for (let i = 0; i < 60; i++) l.step('cold', { x: 0, y: 0.3 })
  const flowed = inventory(l, sealed)
  assert.equal(flowed.broken, 0)
  assert.equal(flowed.breached, 0)
  assert.ok(Math.abs(flowed.total - before.total) < before.total * 1e-5, `${flowed.total} vs ${before.total}`)
  l.dry()
  l.peel()
  line(l, { size: 120, water: 100, load: 0 }, 'wet', 40, 128, 280, 128, 12)
  for (let i = 0; i < 40; i++) l.step('cold', { x: 0, y: 0.5 })
  assert.equal(inventory(l, new Set()).broken, 0)
})

test('a wet resist cell left by an older build gives up only water to a wake', () => {
  const l = new Layer(64, 64)
  const tile = l.touch(0)
  tile.masked = true
  const i = offset(10, 10)
  tile.data.set([0.5, 0, 0, 0, 0, 0, MASK], i)
  tile.data.set([0.5, 0.2, 0.1, 0.1, 0.1, 0, MASK], i + STRIDE)
  const wake = new Wake()
  for (const at of [i, i + STRIDE]) {
    wake.push(tile.data, at, 30, 30, 0.5)
    displace(tile, at, 0.5)
  }
  wake.flush(l)
  assert.deepEqual([...tile.data.subarray(i, i + STRIDE)], [0.25, 0, 0, 0, 0, 0, MASK, 0])
  assert.deepEqual([...tile.data.subarray(i + STRIDE, i + 2 * STRIDE)].map(v => +v.toFixed(6)),
    [0.25, 0.2, 0.1, 0.1, 0.1, 0, MASK, 0])
  const j = offset(30, 30)
  assert.deepEqual([...tile.data.subarray(j, j + STRIDE)], [0.5, 0, 0, 0, 0, 0, 0, 0])
})
