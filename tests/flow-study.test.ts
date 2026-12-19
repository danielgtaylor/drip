import assert from 'node:assert/strict'
import test from 'node:test'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, defaultWater, type Vec } from '../src/materials.ts'
import { BOUND, M, METAL, OIL, R, W, Layer, offset } from '../src/paint.ts'

test('tilted water carries a bloom downhill while it opens across the wet paper', () => {
  function wash(tilt: Vec, diffusion: number) {
    const layer = new Layer(166, 172)
    let initial = 0
    // A small metallic drop centered on the junction of four tiles.
    for (let y = 0; y < layer.height; y++)
      for (let x = 0; x < layer.width; x++) {
        const key = layer.key(x, y)
        const tile = layer.at(x, y) ?? layer.touch(key)
        layer.wake(key, tile)
        const i = offset(x, y)
        tile.data[i + W] = 1.4
        if ((x - 64) ** 2 + (y - 64) ** 2 > 49) continue
        tile.data[i + M] = tile.data[i + R] = tile.data[i + METAL] = 1
        tile.raised = true
        initial++
      }

    const water = { ...defaultWater, diffusion, drips: false }
    for (let i = 0; i < 34; i++) layer.step('cold', tilt, water)
    const g = Math.hypot(tilt.x, tilt.y)
    let mass = 0, dye = 0, metal = 0, across = 0, down = 0, peak = 0
    for (let y = 0; y < layer.height; y++)
      for (let x = 0; x < layer.width; x++) {
        const a = layer.at(x, y)!.data
        const i = offset(x, y)
        const amount = a[i + M]
        assert.ok(amount >= 0 && amount >= a[i + BOUND])
        peak = Math.max(peak, a[i + W])
        mass += amount
        dye += a[i + R]
        metal += a[i + METAL]
        down += (amount * ((x - 64) * tilt.x + (y - 64) * tilt.y)) / g
        if (Math.abs((x - 64) * tilt.y - (y - 64) * tilt.x) > 12 * g) across += amount
      }
    for (const total of [mass, dye, metal]) assert.ok(Math.abs(total - initial) < 0.001)
    assert.ok(down / mass > 25)
    assert.ok(peak < 10, 'the backed-up lip must level at the page edge')
    return across / mass
  }
  for (const tilt of [{ x: 0, y: 0.75 }, { x: 0.63, y: 0.77 }]) {
    assert.ok(wash(tilt, 0) < 0.02)
    assert.ok(wash(tilt, 50) > 0.18)
  }
})

test('a long exchange under tilt stops at dry paper and at an oil barrier', () => {
  for (const barrier of ['dry', 'oil', 'wet']) {
    const layer = new Layer(128, 32)
    layer.phase = 2
    for (const key of [0, 1]) {
      const tile = layer.touch(key)
      layer.wake(key, tile)
      if (barrier === 'oil') tile.oil = new Float32Array(4096 * 4)
      for (let i = 0; i < 64 * 32; i++) {
        const x = tile.x + (i & 63)
        const gap = x >= 62 && x < 66
        tile.data[i * 8 + W] = gap && barrier === 'dry' ? 0 : 1
        if (gap && barrier === 'oil') tile.data[i * 8 + OIL] = 3
        if (x < 62) tile.data[i * 8 + M] = 1
      }
    }
    layer.step('cold', { x: 0, y: 0.8 }, { ...defaultWater, drips: false })
    let crossed = 0
    for (let y = 0; y < 32; y++)
      for (let x = 67; x < 80; x++) crossed += layer.at(x, y)!.data[offset(x, y) + M]
    if (barrier === 'wet') assert.ok(crossed > 1)
    else assert.equal(crossed, 0)
  }
})

test('concentrated color holds its lip while a wetter pass feeds a run', () => {
  const layer = new Layer(300, 280)
  const pass = (water: number) => {
    const brush = new Stroke(layer, { ...defaultBrush, water, size: 38 }, 'paint', 'cold', 42)
    brush.to({ x: 58, y: 91, pressure: 1 })
    brush.to({ x: 198, y: 91, pressure: 1 })
    brush.finish()
    for (let i = 0; i < 36; i++) {
      layer.step('cold', { x: 0, y: 0.75 })
      if (layer.runs.some((r) => !r.pinning)) return true
    }
    return false
  }
  assert.equal(pass(47), false)
  assert.equal(pass(96), true)
})
