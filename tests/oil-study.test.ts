import test from 'node:test'
import assert from 'node:assert/strict'
import { tipBend } from '../src/bristles.ts'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, defaultLight, type Brush, type PaintTool } from '../src/materials.ts'
import { fixedHeight, setOil } from '../src/oil.ts'
import { Layer, M, N, OIL, W, offset } from '../src/paint.ts'
import { renderTile } from '../src/render.ts'

function draw(layer: Layer, pressure: number, options: Partial<Brush> = {}, vertical = false) {
  const brush: Brush = { ...defaultBrush, medium: 'oil', shape: 'round', size: 72, load: 100, ...options }
  const s = new Stroke(layer, brush, 'paint', 'cold', 19971)
  s.to({ x: vertical ? 76 : 12, y: vertical ? 5 : 64, pressure })
  s.to({ x: vertical ? 76 : 244, y: vertical ? 123 : 64, pressure })
  s.finish()
}

function height(layer: Layer, x: number, y: number) {
  return layer.at(x, y)?.data[offset(x, y) + OIL] ?? 0
}

test('round strands bend through gentle curves without folding inside a tight pivot', () => {
  for (const direction of [-1, 1]) {
    assert.equal(tipBend(direction * 0.36, true), direction * 0.36)
    let last = 0
    for (const bend of [0.4, 0.42, 0.6, 1, 1.15, 3, 10]) {
      const curvature = tipBend(direction * bend, true) * direction
      assert.ok(curvature >= last)
      // The centre of curvature must stay outside the whole 1.14r tip.
      assert.ok(1 / curvature > 1.14)
      last = curvature
    }
  }
})

test('increasing pressure after travel widens the bristles without stamping ahead of the tip', () => {
  for (const shape of ['round', 'flat'] as const) {
    const layer = new Layer(256, 144)
    const brush: Brush = { ...defaultBrush, medium: 'oil', size: 120, shape }
    const stroke = new Stroke(layer, brush, 'paint', 'cold', 231)
    const end = { x: 128, y: 72 }
    stroke.to({ x: 24, y: 72, pressure: 0.25 })
    stroke.to({ ...end, pressure: 0.25 })
    assert.equal(height(layer, 128, 120), 0)
    stroke.to({ ...end, pressure: 1 })
    const edge = height(layer, 128, 120)
    assert.ok(edge > 0)
    assert.equal(height(layer, 172, 72), 0)
    stroke.to({ ...end, pressure: 0.35 })
    stroke.finish()
    assert.equal(height(layer, 128, 120), edge)
  }
})

test('a fast oil sweep and smaller pointer moves leave identical paint across tile boundaries', () => {
  const sweep = (step: number) => {
    const layer = new Layer(512, 128)
    // Pick up wet metal partway across, after running off the initial
    // group of tiles. Keep the travel and pressure exactly representable.
    const brush: Brush = { ...defaultBrush, medium: 'oil', size: 125, pickup: 80, limited: true }
    const dot = new Stroke(layer, { ...brush, size: 66, metallic: true }, 'paint', 'cold', 31)
    dot.to({ x: 350, y: 74, pressure: 1 })
    dot.finish()
    const stroke = new Stroke(layer, brush, 'paint', 'cold', 52)
    for (let x = 0; x <= 512; x += step) stroke.to({ x, y: 64, pressure: 1 })
    stroke.finish()
    return { tiles: layer.tiles, tip: stroke.residue }
  }
  const fast = sweep(512), slow = sweep(16)
  assert.deepEqual(fast.tip, slow.tip)
  assert.deepEqual([...fast.tiles.keys()], [...slow.tiles.keys()])
  for (const [key, tile] of fast.tiles) {
    const other = slow.tiles.get(key)!
    for (const field of ['data', 'oil', 'body', 'ground'] as const)
      assert.deepEqual(tile[field], other[field], `tile ${key} ${field}`)
  }
})

test('one sweep matches single dabs over a wash, a wet coat and a set coat, with previews in between', () => {
  const scene = () => {
    const layer = new Layer(512, 128)
    const row = (brush: Partial<Brush>, x: number, end: number, y: number) => {
      const s = new Stroke(layer, { ...defaultBrush, ...brush }, 'paint', 'cold', 61)
      s.to({ x, y, pressure: 1 })
      s.to({ x: end, y, pressure: 1 })
      s.finish()
    }
    // Wet oil up to a tile that begins with a set coat, and a wash that
    // ends just short of a tile without any water.
    row({ medium: 'oil', shape: 'flat', size: 80, load: 100, thickness: 100 }, 110, 170, 64)
    setOil(layer)
    row({ medium: 'oil', size: 60, color: '#d03a20' }, 60, 98, 64)
    row({ size: 60, water: 90 }, 345, 352, 64)
    return layer
  }
  const washMass = (layer: Layer) => {
    let sum = 0
    for (const { data, stain, intercoat } of layer.tiles.values())
      for (let q = 0; q < N; q++) sum += data[q * 8 + M] + (stain?.[q * 5] ?? 0) + (intercoat?.[q * 5] ?? 0)
    return sum
  }
  // These diameters give a spacing that is exactly representable, and
  // no brush here places two dabs within one pixel.
  const cases = [
    ['paint', { size: 31.25, load: 30 }], ['paint', { size: 62.5, shape: 'flat', thickness: 0 }],
    ['paint', { size: 125, pickup: 80 }], ['paint', { size: 31.25, contactVersion: undefined }],
    ['paint', { size: 62.5, load: 0, pickupOnly: true }], ['smudge', { size: 50 }], ['smudge', { size: 100 }],
  ] as [PaintTool, Partial<Brush>][]
  for (const [tool, options] of cases) {
    const sweep = (step: number) => {
      const layer = scene(), pigment = washMass(layer)
      const s = new Stroke(layer, { ...defaultBrush, medium: 'oil', shape: 'round', ...options }, tool, 'cold', 52)
      for (let x = 0; x <= 512; x += step) {
        s.to({ x, y: 64, pressure: 1 })
        if (step === 1 && x % 64 === 8) s.preview().to({ x: x + 24, y: 80, pressure: 1 })
      }
      s.finish()
      assert.ok(Math.abs(washMass(layer) / pigment - 1) < 1e-5, `${tool} ${JSON.stringify(options)} lost pigment`)
      return layer.tiles
    }
    const fast = sweep(512), slow = sweep(1)
    assert.deepEqual([...fast.keys()], [...slow.keys()])
    for (const [key, tile] of fast)
      for (const field of ['data', 'oil', 'ground', 'stain', 'intercoat', 'body'] as const) {
        const a = tile[field], b = slow.get(key)![field]
        assert.ok(a === b || a!.every((v, i) => v === b![i]), `${tool} ${JSON.stringify(options)} tile ${key} ${field}`)
      }
  }
})

test('a large oil brush can interrupt a water tick without overwriting its pending result', () => {
  const wash = () => {
    const layer = new Layer(64, 64)
    const stroke = new Stroke(layer, defaultBrush, 'paint', 'cold', 9)
    stroke.to({ x: 32, y: 32, pressure: 0.8 })
    stroke.finish()
    return layer
  }
  const expected = wash(), actual = wash(), tilt = { x: 0, y: 0.2 }
  expected.step('cold', tilt)
  const tick = actual.stage('cold', tilt, 0)
  let pending = tick.next()
  while (!pending.done) pending = tick.next()
  const oil = new Layer(256, 128)
  draw(oil, 1, { size: 210 })
  draw(oil, 1, { size: 210, shape: 'flat', split: '#ff0080' })
  pending.value.commit()
  assert.deepEqual(actual.at(32, 32)!.data, expected.at(32, 32)!.data)
})

test('a stationary round lays one oil coat at peak pressure on lift', () => {
  const press = (ramp: number[], base: 'paper' | 'wet' | 'set') => {
    const layer = new Layer(128, 128)
    const point = { x: 64, y: 64, pressure: 1 }
    const brush: Brush = { ...defaultBrush, medium: 'oil', size: 88, limited: true }
    if (base !== 'paper') {
      const gold = new Stroke(layer, { ...brush, metallic: true }, 'paint', 'cold', 3)
      gold.to(point)
      gold.finish()
      if (base === 'set') setOil(layer)
    }
    const stroke = new Stroke(layer, { ...brush, color: '#e84129' }, 'paint', 'cold', 8)
    const before = height(layer, 64, 64)
    for (const pressure of ramp) stroke.to({ ...point, pressure })
    assert.equal(height(layer, 64, 64), before)
    stroke.finish()
    // Crossing both tile seams must leave a solid, opaque oil mark
    // with no pigment in the fluid channels.
    const tile = layer.at(64, 64)!
    const i = offset(64, 64)
    assert.equal(tile.data[i + W] + tile.data[i + M], 0)
    assert.equal(layer.active.size, 0)
    const center = height(layer, 64, 64)
    assert.ok(center > 0.6)
    let volume = 0
    for (const t of layer.tiles.values())
      for (let j = OIL; j < t.data.length; j += 8) volume += t.data[j]
    return { volume, center, metal: tile.oil![(i >> 1) + 3], residue: stroke.residue?.[3] }
  }
  for (const base of ['paper', 'wet', 'set'] as const) {
    const direct = press([0.8], base)
    const gradual = press([0.05, 0.12, 0.24, 0.39, 0.52, 0.64, 0.7, 0.8, 0.8, 0.15], base)
    assert.deepEqual(gradual, direct)
    if (base === 'wet') assert.ok(gradual.residue! > 0)
    else assert.equal(gradual.residue, 0)
  }
})

test('squeezing just before or after a one-pixel move starts on the bristles without a round cap', () => {
  for (const vertical of [false, true]) for (const nudge of [0, 1]) {
    const layer = new Layer(192, 192)
    const brush: Brush = { ...defaultBrush, medium: 'oil', size: 96 }
    const stroke = new Stroke(layer, brush, 'paint', 'cold', 231)
    const point = (step: number, pressure: number) =>
      ({ x: vertical ? 64 : 64 + step, y: vertical ? 64 + step : 64, pressure })
    stroke.to(point(0, 0.2))
    if (nudge) stroke.to(point(nudge, 0.2))
    stroke.to(point(nudge, 0.55))
    stroke.to(point(nudge, 1))
    stroke.to(point(96, 1))
    stroke.finish()
    // A disk would extend a full radius *behind* the starting point.
    const back = point(-38, 1)
    assert.equal(height(layer, back.x, back.y), 0)
    assert.ok(height(layer, 64, 64) > 0)
    assert.ok(height(layer, vertical ? 98 : 78, vertical ? 78 : 98) > 0)
  }
})

test('easing off before moving starts a round at the held pressure and preserves its load', () => {
  const draw = (pressures: number[]) => {
    const layer = new Layer(192, 128)
    const brush: Brush = { ...defaultBrush, medium: 'oil', size: 96, limited: true }
    const stroke = new Stroke(layer, brush, 'paint', 'cold', 38)
    for (const pressure of pressures) stroke.to({ x: 60, y: 64, pressure })
    stroke.to({ x: 163, y: 64, pressure: 0.32 })
    stroke.finish()
    return [...layer.tiles.values()].map(t => t.data)
  }
  assert.deepEqual(draw([0.1, 1, 0.65, 0.32]), draw([0.32]))
})

test('a light round keeps a continuous point while a wide brush splits into tufts', () => {
  for (const size of [1, 5, 72]) {
    const layer = new Layer(256, 128)
    draw(layer, 0.15, { size })
    for (let x = 32; x <= 224; x++)
      assert.ok(Math.max(height(layer, x, 63), height(layer, x, 64)) > 0.005)
    if (size === 72) {
      const rows = Array.from({ length: 128 }, (_, y) => y).filter((y) => height(layer, 130, y) > 0.003)
      assert.ok(rows.at(-1)! - rows[0] > 20)
      assert.ok(rows.some((y, i) => i && y - rows[i - 1] > 1))
    }
  }
})

test('a full round raises distinct shoulders while a low load stains the paper', () => {
  const profile = (load: number) => {
    const layer = new Layer(256, 128)
    draw(layer, 0.95, { load })
    return Array.from({ length: 66 }, (_, y) => height(layer, 130, 31 + y))
  }
  const thin = profile(31), medium = profile(73), full = profile(100)
  assert.ok(Math.max(...thin) < 0.4 && thin[33] > 0.1)
  assert.ok(Math.max(...medium) > Math.max(...thin) * 3)
  const shoulder = Math.max(...full.slice(0, 5), ...full.slice(-5))
  assert.ok(shoulder > Math.max(...medium) * 2 && shoulder > full[33] * 1.5)
})

test('the bright lip of a loaded round follows the lamp and disappears at zero reflection', () => {
  const layer = new Layer(256, 128)
  draw(layer, 0.95, { color: '#078b9b' })
  const pixels = new Uint8ClampedArray(N * 4)
  // The red channel of this teal isolates reflected light. Turning
  // shadows off rules out contrast caused by a darkened far side.
  function peak(start: number, y: number, reflection = 56) {
    const light = { ...defaultLight, x: 0, y, reflection, shadow: 0 }
    renderTile(layer, layer.at(128, start)!, 'cold', light, pixels)
    let best = 0
    for (let row = start; row < start + 7; row++) {
      let red = 0
      for (let x = 128; x < 150; x++) red += pixels[offset(x, row) >> 1]
      best = Math.max(best, red / 22)
    }
    return best
  }
  assert.ok(peak(30, -0.55) > peak(92, -0.55) + 45)
  assert.ok(peak(92, 0.55) > peak(30, 0.55) + 45)
  assert.ok(peak(30, -0.55) > peak(30, -0.55, 0) + 120)
})

test('the round carries wet metal across a tile boundary and leaves set pigment alone', () => {
  const carried = (pickup: number, set: boolean) => {
    const layer = new Layer(256, 128)
    draw(layer, 1, { metallic: true }, true)
    if (set) setOil(layer)
    draw(layer, 0.83, { pickup, drag: 68 })
    return layer.at(158, 64)!.oil![(offset(158, 64) >> 1) + 3]
  }
  assert.equal(carried(0, false), 0)
  assert.equal(carried(95, true), 0)
  assert.ok(carried(95, false) > 0.2)
})

test('a stationary wet pickup follows the first tangent even when the press comes in stages', () => {
  const layer = new Layer(128, 160)
  const brush = { ...defaultBrush, medium: 'oil' as const, drag: 0 }
  const spot = new Stroke(layer, { ...brush, size: 24, metallic: true }, 'paint', 'cold', 5)
  spot.to({ x: 45, y: 40, pressure: 1 })
  spot.finish()
  const stroke = new Stroke(layer, brush, 'paint', 'cold', 12)
  for (const pressure of [0.15, 0.45, 1]) stroke.to({ x: 64, y: 40, pressure })
  stroke.to({ x: 64, y: 133, pressure: 1 })
  stroke.finish()
  const metal = (x: number) => layer.at(x, 90)!.oil![(offset(x, 90) >> 1) + 3]
  assert.ok(metal(45) > 0.03)
  assert.equal(metal(83), 0)
})

test('an unloaded round redistributes movable paste without adding oil', () => {
  const layer = new Layer(256, 128)
  draw(layer, 1, {}, true)
  const volume = () => {
    let sum = 0
    for (const tile of layer.tiles.values())
      for (let i = OIL; i < tile.data.length; i += 8) sum += tile.data[i]
    return sum
  }
  const before = volume()
  draw(layer, 0.86, { load: 0, drag: 90 })
  assert.ok(height(layer, 125, 64) > 0.1)
  assert.ok(Math.abs(volume() - before) < 0.01)
})

test('a carried load can cover a set ridge and displace water without lifting either into the tip', () => {
  const layer = new Layer(256, 128)
  draw(layer, 1, { color: '#b63812' }, true)
  setOil(layer)
  const fixed = height(layer, 76, 64)
  const brush: Brush = { ...defaultBrush, medium: 'oil', shape: 'flat', size: 52, metallic: true }
  const dot = new Stroke(layer, brush, 'paint', 'cold', 72)
  dot.to({ x: 185, y: 64, pressure: 1 })
  dot.finish()
  const empty = { ...brush, load: 0, pickupOnly: true }
  const dip = new Stroke(layer, empty, 'paint', 'cold', 75)
  dip.to({ x: 185, y: 64, pressure: 1 })
  dip.finish()
  assert.ok(dip.oilLoad)
  const water = new Stroke(layer, { ...defaultBrush, size: 65 }, 'paint', 'cold', 70)
  water.to({ x: 94, y: 64, pressure: 1 })
  water.finish()
  const sum = (field: number) => {
    let total = 0
    for (const tile of layer.tiles.values()) {
      for (let i = field; i < N * 8; i += 8) total += tile.data[i]
      // Bound wash can be sealed under the newly deposited oil.
      if (field === M) for (const coat of [tile.stain, tile.intercoat])
        if (coat) for (let i = 0; i < coat.length; i += 5) total += coat[i]
    }
    return total
  }
  const before = sum(W), pigment = sum(M)
  const surfaceWater = () => layer.at(94, 64)!.data[offset(94, 64) + W]
  const initial = surfaceWater()
  const mark = new Stroke(layer, { ...empty, pickup: 0 }, 'paint', 'cold', 81, undefined, dip.oilLoad)
  mark.to({ x: 58, y: 64, pressure: 1 })
  mark.to({ x: 132, y: 64, pressure: 1 })
  mark.finish()
  assert.ok(height(layer, 76, 64) > fixed && fixed > 0)
  assert.equal(fixedHeight(layer.at(76, 64)!, offset(76, 64)), fixed)
  assert.ok(surfaceWater() < initial)
  assert.ok(before > 0 && Math.abs(before - sum(W)) < .001)
  assert.ok(pigment > 0 && Math.abs(pigment - sum(M)) < .001)
})
