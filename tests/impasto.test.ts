import test from 'node:test'
import assert from 'node:assert/strict'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, defaultLight, pigment, type Brush, type Point } from '../src/materials.ts'
import { Layer, M, N, OIL, W, offset } from '../src/paint.ts'
import { canSetOil, fixedHeight, groundIndex, SET, setOil } from '../src/oil.ts'
import { renderTile } from '../src/render.ts'

const rim = (l: Layer, side: number) =>
  Math.max(...Array.from({ length: 14 }, (_, i) => at(l, 64, 40 + side * (14 + i))))

const knife: Brush = { ...defaultBrush, medium: 'oil', shape: 'knife', load: 100, size: 50, pickup: 0 }
const left = { x: 16, y: 40, pressure: 1 },
  right = { ...left, x: 108 }
const at = (l: Layer, x: number, y: number, k = OIL) => l.at(x, y)?.data[offset(x, y) + k] ?? 0
const dye = (l: Layer, x: number, y: number, c = 0) => l.at(x, y)!.oil![(offset(x, y) >> 1) + c]
function total(l: Layer) {
  let mass = 0
  for (const t of l.tiles.values()) for (let i = OIL; i < t.data.length; i += 8) mass += t.data[i]
  return mass
}
function paint(l: Layer, opts: Partial<Brush> = {}, a: Point = left, b: Point = right, smudge = false) {
  const s = new Stroke(l, { ...knife, ...opts }, smudge ? 'smudge' : 'paint', 'linen', 813)
  s.to(a)
  s.to(b)
  s.finish()
}

test('a full-pressure wide tip only schedules undo and lighting for tiles it paints', () => {
  const layer = new Layer(640, 640)
  const saved = new Set<number>()
  layer.before = (key) => saved.add(key)
  const p = { x: 320, y: 320, pressure: 1 }
  paint(layer, { shape: 'flat', size: 350 }, p, { ...p, x: 321 })
  assert.ok(layer.changed.size > 1)
  assert.deepEqual(layer.changed, saved)
  for (const key of saved) {
    const tile = layer.tiles.get(key)!
    assert.ok(tile.data.some((v, i) => i % 8 === OIL && v > 0))
  }
})

test('a bristle preview over wet oil keeps its own coat and pigment across shared scratch use', () => {
  const layer = new Layer(144, 80)
  paint(layer, { metallic: true })
  const brush: Brush = { ...knife, shape: 'flat', pickup: 70, split: '#ec312c', size: 37 }
  const s = new Stroke(layer, brush, 'paint', 'linen', 71)
  s.to(left)
  s.to({ ...left, x: 75 })
  const before = total(layer)
  const preview = s.preview()
  const finish = (stroke: Stroke) => {
    stroke.to({ ...right, pressure: 0.51 })
    stroke.to({ x: 61, y: 35, pressure: 1 })
    stroke.finish()
  }
  finish(preview)
  assert.equal(total(layer), before)
  paint(new Layer(144, 80), { shape: 'fan', color: '#2792ef' })
  finish(s)
  for (const [k, tile] of layer.tiles) {
    const visible = preview.layer.tiles.get(k)!
    for (const field of ['data', 'oil', 'ground', 'body'] as const)
      assert.deepEqual(tile[field], visible[field])
  }
})

test('a knife adds the same volume per pass, including when it planes older ridges across tiles', () => {
  const l = new Layer(144, 80)
  paint(l)
  const mass = total(l)
  const height = at(l, 64, 40)
  for (let n = 1; n < 6; n++) paint(l)
  assert.ok(Math.abs(total(l) - mass * 6) < 0.05)
  assert.ok(at(l, 64, 40) > height * 4)
  assert.ok(rim(l, 1) > 1.6 * at(l, 64, 40))
})

test('pen tilt reverses the rolled lip, and lift leaves a raised tip only in the committed layer', () => {
  function slope(tiltY: number) {
    const l = new Layer(144, 80)
    paint(l, { roll: 0 }, { ...left, tiltY }, { ...right, tiltY })
    return rim(l, 1) - rim(l, -1)
  }
  assert.ok(slope(-58) > 2 && slope(58) < -2)
  const l = new Layer(144, 80)
  const s = new Stroke(l, { ...knife, lift: 100 }, 'paint', 'linen', 35)
  s.to(left)
  s.to({ ...right, x: 58 })
  const before = total(l)
  const preview = s.preview()
  preview.to(right)
  preview.finish()
  assert.equal(total(l), before)
  s.to(right)
  const mid = total(l)
  s.finish()
  assert.ok(total(l) > mid)
  for (const [k, t] of l.tiles) assert.deepEqual(t.data, preview.layer.tiles.get(k)?.data)
})

test('split-load petals carry distinct bands and a subtractive seam along the stroke', () => {
  const l = new Layer(144, 80)
  paint(l, { color: '#ffdd10', split: '#1852bd', balance: 50 })
  for (const x of [43, 63, 64, 90]) {
    assert.ok(dye(l, x, 23) < 0.5 && dye(l, x, 57) > 1.4)
    assert.ok(dye(l, x, 23, 2) > dye(l, x, 57, 2))
    assert.ok(Array.from({ length: 20 }, (_, i) => dye(l, x, i + 30)).some((v) => v > 0.75 && v < 1.4))
  }
})

test('low pickup keeps both petal colors visible over a dark wet ground', () => {
  const sweep = (pickup: number) => {
    const l = new Layer(144, 80)
    paint(l, { color: '#09544d', metallic: true })
    paint(l, { color: '#d95322', split: '#ffdb61', balance: 45, pickup })
    return l
  }
  const light = sweep(8)
  // A little of the ground travels with the knife, while its two edges
  // retain different green absorption and both still reflect red.
  assert.ok(dye(light, 94, 26, 1) - dye(light, 94, 54, 1) > 0.6)
  for (const y of [26, 54]) {
    assert.ok(dye(light, 94, y) < 0.5)
    assert.ok(dye(light, 94, y, 3) > 0 && dye(light, 94, y, 3) < 0.15)
  }
  assert.ok(dye(sweep(90), 94, 40, 3) > 0.6)
})

test('set paint resists mixing, scraping removes only the new skin and restores its buried metal', () => {
  const l = new Layer(144, 80)
  paint(l, { color: '#eda327', metallic: true })
  const initial = total(l)
  setOil(l)
  paint(l, { strength: 100 }, left, right, true)
  assert.equal(total(l), initial)
  const before = at(l, 64, 40)
  paint(l, { color: '#182168', pickup: 95 })
  assert.equal(dye(l, 64, 40, 3), 0)
  paint(l, { color: '#fd441b', blade: 'flex', pickup: 25 })
  assert.ok(at(l, 64, 40) > before)
  paint(l, { scrape: true, strength: 100, size: 24 }, left, right, true)
  assert.equal(at(l, 64, 40), before)
  assert.equal(dye(l, 64, 40, 3), 1)
  assert.ok(Math.abs(dye(l, 64, 40) - pigment('#eda327')[0]) < 1e-5)
})

test('separate wet films cannot exchange dye uphill until water clears the crest', () => {
  const wet = (rise: number) => {
    const l = new Layer(128, 8)
    for (let k = 0; k < 2; k++) {
      const tile = l.touch(k)
      tile.oil = new Float32Array(4096 * 4)
      l.wake(k, tile)
      for (let i = 0; i < 64 * 8; i++) {
        tile.data[i * 8 + W] = 1
        tile.data[i * 8 + OIL] = 1 + rise * k
        tile.data[i * 8 + M] = 1 - k
      }
    }
    l.step('cold', { x: 0, y: 0 })
    return at(l, 64, 4, M)
  }
  assert.equal(wet(10), 0)
  assert.ok(wet(0.45) > 0.01)
})

test('spray, tube and stipple produce repeatable colored relief, including taps', () => {
  for (const shape of ['spray', 'tube', 'stipple'] as const) {
    const l = new Layer(128, 80),
      replay = new Layer(128, 80)
    const p = { ...left, x: 64 }
    for (const t of [l, replay]) paint(t, { shape, split: '#bc2645' }, p, p)
    assert.ok(total(l) > 0)
    for (const [k, tile] of l.tiles) {
      assert.deepEqual(tile.data, replay.tiles.get(k)?.data)
      assert.deepEqual(tile.oil, replay.tiles.get(k)?.oil)
    }
  }
})

test('a tall new deposit casts past the old 16 px limit and relights across a seam', () => {
  const l = new Layer(128, 64)
  const tile = l.touch(0)
  tile.oil = new Float32Array(4096 * 4)
  tile.body = new Uint16Array(4096)
  for (let x = 55; x < 64; x++) for (let y = 8; y < 55; y++) tile.data[offset(x, y) + OIL] = 18
  const other = l.touch(1)
  const alpha = (x: number) => {
    const data = new Uint8ClampedArray(16384)
    renderTile(l, other, 'cold', { ...defaultLight, x, y: 0 }, data)
    return data[(offset(82, 31) >> 1) + 3]
  }
  assert.ok(alpha(-0.93) > 10)
  assert.equal(alpha(0.93), 0)
})

test('a tilted wash crosses a thin glaze but backs up against stacked metallic knife strokes', () => {
  function overflow(passes: number, thickness: number) {
    const l = new Layer(192, 224)
    const line = (options: Partial<Brush>, x: number, y: number, end: number) => {
      const s = new Stroke(l, { ...defaultBrush, ...options }, 'paint', 'cold', 1501)
      s.to({ x, y, pressure: 1 })
      s.to({ x: end, y, pressure: 1 })
      s.finish()
    }
    const pigmentBelow = (start: number) => {
      let sum = 0
      for (let y = start; y < l.height; y++) for (let x = 0; x < l.width; x++) sum += at(l, x, y, M)
      return sum
    }
    for (let i = 0; i < passes; i++) {
      line(
        { ...knife, size: 32, stiffness: 90, thickness, load: 99, roll: -65, metallic: true },
        -15,
        102,
        211,
      )
    }
    line({ water: 100, size: 50 }, 36, 38, 156)
    const ink = pigmentBelow(0)
    for (let i = 0; i < 16; i++) l.step('cold', { x: 0, y: 0.85 })
    assert.ok(Math.abs(pigmentBelow(0) - ink) < 0.01)
    assert.ok(pigmentBelow(80) > 100)
    return pigmentBelow(121)
  }
  assert.ok(overflow(1, 2) > 100)
  assert.equal(overflow(3, 95), 0)
})

test('a smudge mobilizes buried wet ridges and carries their color and metal across a tile edge', () => {
  const l = new Layer(144, 80)
  paint(l, { color: '#1554b9', metallic: true })
  paint(l, { color: '#ffdb18', shape: 'flat' })
  function inventory() {
    const mass = [total(l), 0, 0, 0, 0]
    for (const tile of l.tiles.values()) {
      for (let i = 0; i < tile.data.length; i += 8) {
        const h = tile.data[i + OIL]
        if (!h) continue
        const g = groundIndex(i),
          under = tile.ground?.[g] ?? 0
        for (let c = 0; c < 4; c++)
          mass[1 + c] += tile.oil![(i >> 1) + c] * (h - under) + (under ? under * tile.ground![g + 1 + c] : 0)
      }
    }
    return mass
  }
  const i = offset(64, 40)
  const before = inventory()
  const buried = () => l.at(64, 40)!.ground![groundIndex(i)]
  const first = buried()
  assert.ok(first > 0)
  paint(l, { shape: 'flat', strength: 95 }, left, right, true)
  assert.ok(buried() < first * 0.1)
  const after = inventory()
  for (const [i, v] of before.entries()) assert.ok(Math.abs(v - after[i]) < 0.01)
})

test('oil dry fixes only the brushed portion without drying the wash above it', () => {
  const l = new Layer(144, 80)
  paint(l)
  const x = 41,
    y = 40,
    i = offset(x, y)
  const tile = l.at(x, y)!
  tile.data[i + W] = 1
  l.wake(l.key(x, y), tile)
  const h = at(l, x, y)
  const brush = new Stroke(l, { ...knife, size: 23 }, 'dry', 'linen', 12)
  brush.to({ x, y, pressure: 1 })
  brush.finish()
  assert.equal(fixedHeight(l.at(x, y)!, i), h)
  assert.equal(at(l, x, y, W), 1)
  assert.equal(fixedHeight(l.at(90, y)!, offset(90, y)), 0)
  assert.ok(canSetOil(l))
  setOil(l)
  assert.equal(canSetOil(l), false)
  paint(l, { shape: 'round', strength: 100 }, left, right, true)
  assert.equal(at(l, x, y), h)
  assert.equal(canSetOil(l), false)
})

test('bristles follow the drag, smooth relaxes its grooves and ripple retains transverse waves', () => {
  const slope = (mode?: Brush['smear']) => {
    const l = new Layer(144, 144)
    paint(l, { shape: 'flat', thickness: 99, size: 64 })
    paint(
      l,
      { shape: 'round', size: 66, strength: 85, ...(mode ? { smear: mode } : {}) },
      { x: 64, y: 37, pressure: 1 },
      { x: 64, y: 122, pressure: 1 },
      true,
    )
    let dx = 0,
      dy = 0
    for (let y = 75; y < 106; y++)
      for (let x = 50; x < 78; x++) {
        const h = at(l, x, y)
        dx += Math.abs(h - at(l, x + 1, y))
        dy += Math.abs(h - at(l, x, y + 1))
      }
    return { dx, dy }
  }
  const bristles = slope(),
    smooth = slope('smooth'),
    ripple = slope('ripple')
  assert.ok(bristles.dx > 3 * bristles.dy)
  assert.ok(smooth.dx < bristles.dx * 0.45)
  assert.ok(ripple.dy > bristles.dy * 2)
})

test('set metal never tints the loaded hairs or their trail, even after many light contacts', () => {
  for (const shape of ['flat', 'knife'] as const) {
    const l = new Layer(144, 80)
    paint(l, { metallic: true, size: 26 }, { x: 54, y: 10, pressure: 1 }, { x: 54, y: 70, pressure: 1 })
    setOil(l)
    const before = at(l, 54, 40)
    paint(l, { shape, load: 40, pickup: 100, thickness: 12, dirty: true })
    assert.ok(at(l, 54, 40) > before)
    for (const x of [54, 60, 65, 78, 90]) assert.equal(dye(l, x, 40, 3), 0)
    paint(l, { scrape: true, strength: 100 }, left, right, true)
    assert.equal(at(l, 54, 40), before)
    assert.equal(dye(l, 54, 40, 3), 1)
  }
})

test('a raised set wall stops a smudge at the near face in both directions', () => {
  for (const reverse of [false, true]) {
    const l = new Layer(128, 64)
    const reflect = (x: number) => (reverse ? 127 - x : x)
    // A thin vertical barrier straddles the tile seam. The wet load
    // is lower than the ledge and should gather against it.
    for (let x = 34; x < 66; x++)
      for (let y = 0; y < 64; y++) {
        const px = reflect(x),
          i = offset(px, y),
          t = l.at(px, y) ?? l.touch(l.key(px, y))
        t.oil ??= new Float32Array(N * 4)
        t.body ??= new Uint8Array(N)
        if (x >= 62) {
          t.data[i + OIL] = 9
          t.body[i >> 3] = SET + 50
        } else if (x < 50 && y >= 16 && y < 48) t.data[i + OIL] = 1
      }
    const before = total(l)
    paint(
      l,
      { shape: 'round', size: 50, strength: 90 },
      { x: reflect(38), y: 32, pressure: 1 },
      { x: reflect(98), y: 32, pressure: 1 },
      true,
    )
    assert.ok(at(l, reflect(61), 32) > 1)
    assert.ok(Math.abs(before - total(l)) < 0.01)
    for (let x = 62; x < 128; x++) assert.ok(Math.abs(at(l, reflect(x), 32) - (x < 66 ? 9 : 0)) < 0.001)
  }
})

test('a loaded brush pushes a wet wash to the shoulders without leaving stripes or losing pigment', () => {
  for (const shape of ['knife', 'flat'] as const) {
    const l = new Layer(144, 96)
    // A band of unbound color spanning a tile edge. No clock steps.
    for (let x = 16; x < 122; x++)
      for (let y = 36; y < 54; y++) {
        const t = l.at(x, y) ?? l.touch(l.key(x, y)),
          i = offset(x, y)
        t.data[i + W] = 0.9
        t.data[i + M] = 0.4
        l.wake(l.key(x, y), t)
      }
    paint(l, { shape, metallic: true, thickness: 88 }, { ...left, y: 45 }, { ...right, x: 122, y: 45 })
    let water = 0,
      dye = 0,
      side = 0,
      centerPeak = 0
    for (let x = 0; x < l.width; x++)
      for (let y = 0; y < l.height; y++) {
        const w = at(l, x, y, W)
        water += w
        dye += at(l, x, y, M)
        if (Math.abs(y - 45) > 20) side += w
        if (x > 40 && x < 106 && Math.abs(y - 45) < 5) centerPeak = Math.max(centerPeak, w)
      }
    assert.ok(Math.abs(water - 106 * 18 * 0.9) < 0.001)
    assert.ok(Math.abs(dye - 106 * 18 * 0.4) < 0.001)
    assert.ok(side > water * 0.8)
    assert.ok(centerPeak < 0.2)
  }
})

test('a protected dry stain returns after scraping, including across a tile seam', () => {
  for (const shape of ['knife', 'tube', 'flat', 'round'] as const) {
    const l = new Layer(144, 80)
    paint(l, { ...defaultBrush, metallic: true, shape: 'flat', size: 44 })
    l.dry()
    const read = () => [63, 64].map((x) => Array.from({ length: 7 }, (_, k) => at(l, x, 40, k)))
    const before = read()
    assert.ok(before.every((p) => p[M] > 0))
    paint(l, { shape })
    assert.equal(at(l, 64, 40, M), 0)
    for (const [key, t] of l.tiles) l.tiles.set(key, t.clone())
    paint(l, { scrape: true, strength: 100, size: 72 }, left, right, true)
    assert.deepEqual(read(), before)
  }
})

test('violet dries on a raised red lip at a tile boundary and filters its highlights', () => {
  for (const quick of [false, true]) {
    const l = new Layer(128, 64)
    const t = l.touch(0)
    t.raised = true
    t.oil = new Float32Array(N * 4)
    t.body = new Uint16Array(N).fill(80)
    const red = pigment('#ef4125')
    for (let q = 0; q < N; q++) {
      t.data[q * 8 + OIL] = q % 64 === 63 ? 4 : 1
      t.oil.set(red, q * 4)
    }
    const ys = Array.from({ length: 11 }, (_, n) => 32 + n)
    function readLip() {
      const pixels = new Uint8ClampedArray(N * 4)
      renderTile(l, t, 'cold', { ...defaultLight, x: -0.84, y: 0 }, pixels)
      return [0, 2].map((c) => ys.reduce((sum, y) => sum + pixels[(offset(63, y) >> 1) + c], 0) / ys.length)
    }
    const bare = readLip()
    paint(l, { ...defaultBrush, color: '#6f489f', size: 38, load: 85 })
    if (quick) l.dry()
    else for (let i = 0; i < 500 && l.active.size; i++) l.step('cold', { x: 0, y: 0 })
    assert.equal(l.active.size, 0)
    assert.ok(ys.every((y) => at(l, 63, y, M) > 0.2))
    assert.equal(at(l, 63, 4, M), 0)
    const glazed = readLip()
    assert.ok(glazed[0] < bare[0] * 0.8 && glazed[1] > bare[1] + 10)
    assert.equal(at(l, 63, 40), 4)
    assert.equal(dye(l, 63, 40), red[0])
  }
})

test('scraping fresh oil reveals the wash dried on a set ridge', () => {
  const l = new Layer(144, 80)
  paint(l, { color: '#ef4125' })
  setOil(l)
  paint(l, { ...defaultBrush, color: '#6f489f', shape: 'flat', size: 44 })
  l.dry()
  const read = () => [63, 64].map((x) => Array.from({ length: 8 }, (_, k) => at(l, x, 40, k)))
  const before = read()
  assert.ok(before.every((p) => p[M] > 0))
  paint(l, { color: '#eccd40' })
  assert.ok(read().every((p) => p[M] === 0))
  for (const [key, t] of l.tiles) l.tiles.set(key, t.clone())
  paint(l, { scrape: true, strength: 100, size: 72 }, left, right, true)
  assert.deepEqual(read(), before)
})

test('setting a thin oil pass keeps the color visible through its gaps', () => {
  const l = new Layer(144, 80)
  paint(l, { color: '#ef4125' })
  setOil(l)
  paint(l, { ...defaultBrush, color: '#6f489f', shape: 'flat', size: 44 })
  l.dry()
  paint(l, { color: '#eecc20', shape: 'flat', load: 12, thickness: 12 })
  const view = () => {
    const pixels = new Uint8ClampedArray(N * 4)
    renderTile(l, l.at(63, 40)!, 'cold', defaultLight, pixels)
    return pixels
  }
  const before = view()
  assert.equal(at(l, 63, 40, M), 0)
  setOil(l)
  assert.ok(at(l, 63, 40, M) > 0)
  assert.deepEqual(view(), before)
})

test('gold crests shed a dilute wash, retain more pigment under load and still reflect the lamp', () => {
  // The crest at x=63 drains into a groove across the tile seam.
  function gilded(load: number, quick: boolean) {
    const l = new Layer(128, 32)
    const gold = pigment('#d89524')
    for (let key = 0; key < 2; key++) {
      const t = l.touch(key)
      t.oil = new Float32Array(N * 4)
      t.raised = true
      for (let q = 0; q < 64 * 32; q++) {
        t.data[q * 8 + OIL] = q % 4 === 3 ? 3.2 : 0.7
        t.oil.set(gold, q * 4)
        t.oil[4 * q + 3] = 1
      }
    }
    paint(
      l,
      { ...defaultBrush, size: 28, color: '#6f489f', load },
      { ...left, y: 16 },
      { ...right, y: 16 },
    )
    const sum = () => {
      let count = 0
      for (const t of l.tiles.values()) for (let i = M; i < t.data.length; i += 8) count += t.data[i]
      return count
    }
    const before = sum()
    if (quick) l.dry()
    else for (let i = 0; i < 500 && l.active.size; i++) l.step('cold', { x: 0.26, y: 0 })
    const pixels = new Uint8ClampedArray(N * 4)
    assert.equal(l.active.size, 0)
    assert.ok(Math.abs(sum() - before) < 0.001)
    const ys = Array.from({ length: 12 }, (_, i) => i + 10)
    const column = (x: number) => ys.reduce((s, y) => s + at(l, x, y, M), 0)
    const green = (x: number) => {
      renderTile(l, l.at(63, 16)!, 'cold', { ...defaultLight, x, y: -0.5 }, pixels)
      return ys.reduce((s, y) => s + pixels[(offset(63, y) >> 1) + 1], 0) / ys.length
    }
    assert.ok(column(63) < column(64) * 0.3)
    assert.ok(green(0.34) > green(-0.53) + 30)
    return { crest: column(63), reflected: green(0.34) }
  }

  for (const quick of [true, false]) {
    const light = gilded(20, quick), rich = gilded(85, quick)
    assert.ok(light.crest > 0 && rich.crest > light.crest * 4)
    assert.ok(rich.reflected < light.reflected - 20)
  }
})

test('sparse tufts leave gaps in wet oil even with drag, while a full brush covers the bed', () => {
  const coverage = (bristles: number) => {
    const l = new Layer(144, 80)
    paint(l, { size: 76, color: '#997700' })
    const sample = () => Array.from({ length: 60 }, (_, i) => at(l, 64, i + 10))
    const old = sample()
    paint(l, { size: 72, shape: 'flat', bristles, drag: 75, color: '#120ab0' })
    return sample().filter((height, i) => height !== old[i]).length
  }
  const sparse = coverage(5)
  assert.ok(sparse > 10 && sparse < 48)
  assert.ok(coverage(92) > sparse + 10)
})

test('easing off a splayed flat leaves a thin broken film across a broad footprint', () => {
  const l = new Layer(144, 80)
  const s = new Stroke(l, { ...knife, shape: 'flat', size: 72, bristles: 73 }, 'paint', 'linen', 813)
  s.to(left)
  s.to({ ...left, x: 74 })
  s.to({ ...left, x: 98, pressure: 0.18 })
  s.to({ ...left, x: 134, pressure: 0.18 })
  s.finish()
  const span = (x: number) => Array.from({ length: 80 }, (_, y) => y).filter(y => at(l, x, y) > 0)
  const mass = (x: number) => span(x).reduce((sum, y) => sum + at(l, x, y), 0)
  const hairs = span(114)
  assert.ok(hairs.at(-1)! - hairs[0] > 40)
  assert.ok(hairs.some((y, i) => i && y > hairs[i - 1] + 1))
  assert.ok(mass(114) < mass(50) / 4)
})
