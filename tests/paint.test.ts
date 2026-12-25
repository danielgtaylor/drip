import test from 'node:test'
import assert from 'node:assert/strict'
import { Layer, Tile, M, BOUND, OIL, W, R, B, G, METAL, offset } from '../src/paint.ts'
import { Stroke, Smoother } from '../src/brush.ts'
import { residueProfile } from '../src/bristles.ts'
import { defaultBrush, defaultLight, defaultWater } from '../src/materials.ts'
import { invalidate, paintChanges, renderTile } from '../src/render.ts'

function sample(layer: Layer, k: number) {
  let sum = 0,
    x = 0,
    y = 0
  for (const t of layer.tiles.values())
    for (let i = 0; i < t.data.length; i += 8) {
      const m = t.data[i + k]
      sum += m
      x += m * (t.x + ((i >> 3) & 63))
      y += m * (t.y + (i >> 9))
    }
  return { sum, x: x / sum, y: y / sum }
}
const point = { x: 58, y: 31, pressure: 1 }
const dab = { ...defaultBrush, water: 100, size: 16 }

test('tilt transports paint across tile boundaries without losing pigment', () => {
  const l = new Layer(128, 64)
  new Stroke(l, dab, 'paint', 'cold', 42).to(point)
  const initial = sample(l, M),
    water = sample(l, W)
  for (let n = 0; n < 42; n++) l.step('cold', { x: 1, y: 0 })
  assert.ok(sample(l, M).x > initial.x + 5)
  for (const k of [R, G, B, M, W]) {
    for (const t of l.tiles.values())
      for (let i = k; i < t.data.length; i += 8) assert.ok(t.data[i] >= -0.00001)
  }
  assert.ok(Math.abs(sample(l, M).sum - initial.sum) < 0.001)
  assert.ok(sample(l, W).sum < water.sum)
  l.dry()
  assert.equal(sample(l, W).sum, 0)
  assert.equal(l.active.size, 0)
})

test('water keeps to an odd-sized page, conserves each pigment and never crosses a sealed line', () => {
  // The seal and the page end in the middle of a group of four, on both sweeps.
  const width = 75, height = 70, right = 66, bottom = 65
  const l = new Layer(width, height)
  for (let y = 0; y <= bottom; y++)
    for (let x = 0; x <= right; x++) {
      const t = l.tiles.get(l.key(x, y)) ?? l.touch(l.key(x, y))
      const i = offset(x, y)
      if (x === right || y === bottom) t.data[i + BOUND] = -1
      else t.data.set([1 + (x % 7) / 7, 0.6, 0.5, 0.2, 0.1 * (y % 3), 0.05], i)
    }
  for (const [key, t] of l.tiles) l.wake(key, t)
  const channels = [M, R, G, B, METAL], before = channels.map((k) => sample(l, k).sum)
  for (let n = 0; n < 12; n++) l.step('cold', { x: 0.1, y: 0.05 })
  channels.forEach((k, n) => assert.ok(Math.abs(sample(l, k).sum / before[n] - 1) < 1e-5))
  let wet = 0
  for (const t of l.tiles.values())
    for (let i = 0; i < t.data.length; i += 8) {
      const x = t.x + ((i >> 3) & 63), y = t.y + (i >> 9)
      if (x < right && y < bottom) wet += +(t.data[i + W] > 0.5)
      else assert.ok(t.data[i + W] === 0 && t.data[i + M] === 0, `${x}, ${y}`)
    }
  assert.equal(wet, right * bottom)
})

test('equal ultramarine and yellow deposits reflect primarily green', () => {
  const l = new Layer(64, 64)
  for (const color of ['#2855b9', '#ffdc12']) new Stroke(l, { ...dab, color }, 'paint', 'cold', 1).to(point)
  const pixels = new Uint8ClampedArray(64 * 64 * 4)
  renderTile(l, l.tiles.get(0)!, 'cold', defaultLight, pixels)
  const [r, g, b] = pixels.slice(offset(58, 31) / 2)
  assert.ok(g > r && g > b)
})

test('water sits on impasto and leaves its relief and color intact', () => {
  const l = new Layer(64, 64)
  const oil = new Stroke(l, { ...dab, medium: 'oil', metallic: true }, 'paint', 'cold', 2)
  oil.to(point)
  oil.finish()
  const pigment = l.tiles.get(0)!.oil!.slice()
  new Stroke(l, dab, 'wet', 'cold', 3).to(point)
  const t = l.tiles.get(0)!,
    i = offset(58, 31)
  assert.ok(t.data[i + OIL] > 0)
  assert.ok(t.data[i + W] > 0)
  assert.deepEqual(t.oil, pigment)
  const a = new Uint8ClampedArray(64 * 64 * 4),
    b = a.slice()
  renderTile(l, t, 'cold', defaultLight, a)
  renderTile(l, t, 'cold', { ...defaultLight, x: 0.7 }, b)
  assert.notDeepEqual(a, b)
})

test('pulled input lags the pointer, direct mode bypasses filtering', () => {
  const s = new Smoother()
  s.pull(point, 50)
  assert.ok(s.pull({ ...point, x: 64 }, 50).x < 64)
  assert.equal(s.pull(point, 0), point)
})

test('a pool develops a rivulet that follows changes in gravity', () => {
  const layer = new Layer(128, 128)
  const brush = new Stroke(layer, { ...dab, size: 26 }, 'paint', 'hot', 14)
  brush.to({ x: 10, y: 32, pressure: 1 })
  brush.to({ x: 115, y: 32, pressure: 1 })
  const initial = sample(layer, M).sum
  for (let i = 0; i < 15 && !layer.runs.some((r) => !r.pinning); i++) layer.step('hot', { x: 0, y: 1 })
  assert.ok(layer.runs.some((r) => !r.pinning))
  const drop = layer.runs[0],
    { x, y } = drop
  for (let i = 0; i < 4; i++) layer.step('hot', { x: 0, y: 1 })
  for (let i = 0; i < 4; i++) layer.step('hot', { x: x > 64 ? -1 : 1, y: 0 })
  const head = layer.runs.find((r) => r.originX === drop.originX && r.originY === drop.originY)!
  assert.ok(head.y > y + 1)
  assert.ok(Math.abs(head.x - x) > 1)
  assert.ok(Math.abs(sample(layer, M).sum - initial) < 0.01)
  layer.dry()
  assert.equal(layer.runs.length, 0)
})

test('absorbent surfaces dry faster, and a wet brush lifts dry pigment', () => {
  function remaining(paper: 'hot' | 'kraft') {
    const layer = new Layer(64, 64)
    new Stroke(layer, dab, 'paint', paper, 12).to(point)
    layer.dry()
    const a = layer.tiles.get(0)!.data,
      k = offset(58, 31)
    assert.equal(a[k + M], a[k + BOUND])
    new Stroke(layer, dab, 'wet', paper, 12).to(point)
    assert.ok(a[k + BOUND] < a[k + M])
    const before = sample(layer, W).sum
    for (let i = 0; i < 10; i++) layer.step(paper, { x: 0, y: 0 })
    return sample(layer, W).sum / before
  }
  assert.ok(remaining('kraft') < remaining('hot'))
})

test('pressure controls coverage, and only a dirty brush carries pigment', () => {
  const light = new Layer(64, 64),
    heavy = new Layer(64, 64)
  new Stroke(light, dab, 'paint', 'cold', 1).to({ ...point, pressure: 0.1 })
  const blue = new Stroke(heavy, { ...dab, dirty: true }, 'paint', 'cold', 1)
  blue.to(point)
  assert.ok(sample(heavy, M).sum > sample(light, M).sum * 4)
  assert.ok(blue.residue)
  const yellow = { ...dab, color: '#ffdc12', dirty: false }
  const clean = new Stroke(light, yellow, 'paint', 'cold', 2, blue.residue)
  const stained = new Stroke(light, { ...yellow, dirty: true }, 'paint', 'cold', 2, blue.residue)
  assert.ok(clean.ink[0] === 0)
  assert.ok(stained.ink[0] > 0.4)
})

function line(
  l: Layer,
  brush: Partial<typeof defaultBrush>,
  x: number,
  y: number,
  endX: number,
  endY: number,
  tool: import('../src/materials.ts').PaintTool = 'paint',
) {
  const pen = new Stroke(l, { ...defaultBrush, ...brush }, tool, 'cold', 3205)
  pen.to({ x, y, pressure: 1 })
  pen.to({ x: endX, y: endY, pressure: 1 })
  pen.finish()
}

const at = (l: Layer, x: number, y: number, k: number) => l.at(x, y)?.data[offset(x, y) + k] ?? 0
const level = { x: 0, y: 0 }

test('a moving film patches only its bounds and pending edits still match a full relight', () => {
  const l = new Layer(64, 64)
  const canvas = new Uint8ClampedArray(4096 * 4)
  let area = 0
  const ctx = {
    createImageData: () => ({ data: new Uint8ClampedArray(canvas.length) }),
    putImageData(img: ImageData, _x: number, _y: number, x = 0, y = 0, w = 64, h = 64) {
      area = w * h
      for (let row = y; row < y + h; row++) {
        const i = (row * 64 + x) * 4
        canvas.set(img.data.subarray(i, i + w * 4), i)
      }
    },
  } as unknown as CanvasRenderingContext2D
  const check = (light = defaultLight) => {
    area = 0
    paintChanges(l, ctx, 'cold', light)
    const full = new Uint8ClampedArray(canvas.length)
    renderTile(l, l.tiles.get(0)!, 'cold', light, full)
    assert.deepEqual(canvas, full)
    return area
  }
  line(l, { medium: 'oil', shape: 'knife', metallic: true, size: 32 }, 0, 32, 64, 32)
  line(l, dab, 23, 31, 40, 30)
  check()
  l.step('cold', level)
  assert.ok(check() < 4096 && area > 0)
  l.step('cold', level)
  l.step('cold', level)
  line(l, { size: 5 }, 2, 4, 5, 4)
  line(l, { size: 5 }, 54, 49, 55, 50)
  assert.ok(check() < 4096 && area > 0)
  l.step('cold', level)
  line(l, { medium: 'oil', shape: 'flat', size: 7 }, 28, 15, 29, 45)
  assert.equal(check(), 4096)
  l.step('cold', level)
  check()
  invalidate(l, true)
  assert.equal(check({ ...defaultLight, x: 0.88 }), 4096)
})

test('an oil stroke relights everything its normals and shadows reach, and little else', () => {
  const l = new Layer(192, 192)
  const canvas = new Uint8ClampedArray(192 * 192 * 4)
  let area = 0
  const ctx = {
    createImageData: () => ({ data: new Uint8ClampedArray(4096 * 4) }),
    putImageData(img: ImageData, tx: number, ty: number, x = 0, y = 0, w = 64, h = 64) {
      area += w * h
      for (let row = y; row < y + h; row++) {
        const i = (row * 64 + x) * 4
        canvas.set(img.data.subarray(i, i + w * 4), ((ty + row) * 192 + tx + x) * 4)
      }
    },
  } as unknown as CanvasRenderingContext2D
  const full = new Uint8ClampedArray(4096 * 4), row = 64 * 4
  const knife = { ...dab, medium: 'oil', shape: 'knife', thickness: 90, size: 30 } as const
  // Marks beside a seam, on both sides of it, and across a corner.
  const marks = [[knife, 74, 96], [knife, 118, 96], [{ ...knife, shape: 'round', size: 9 }, 96, 70], [knife, 126, 126]] as const
  line(l, knife, 70, 70, 122, 122)
  // A low lamp from every side.
  for (const [x, y] of [[-0.54, -0.6], [0.9, 0], [-0.9, 0.1], [0, 0.9], [0.1, -0.9]]) {
    const light = { ...defaultLight, x, y }
    invalidate(l, true)
    paintChanges(l, ctx, 'cold', light)
    for (const [brush, u, v] of marks) {
      line(l, brush, u, v, u + 4, v + 3)
      area = 0
      paintChanges(l, ctx, 'cold', light)
      assert.ok(area > 0 && area < 4 * 4096)
      for (let key = 0; key < 9; key++) {
        const tx = (key % 3) * 64, ty = Math.floor(key / 3) * 64
        renderTile(l, l.tiles.get(key) ?? new Tile(tx, ty), 'cold', light, full)
        for (let r = 0; r < 64; r++) {
          const i = ((ty + r) * 192 + tx) * 4
          assert.deepEqual(canvas.subarray(i, i + row), full.subarray(r * row, (r + 1) * row))
        }
      }
    }
  }
})

test('a wash leaves nearby cast shadows alone unless the brush has changed the relief', () => {
  const l = new Layer(192, 64)
  const painted: number[] = []
  const ctx = {
    createImageData: () => ({ data: new Uint8ClampedArray(4096 * 4) }),
    putImageData(_img: ImageData, x: number) {
      painted.push(x)
    },
  } as unknown as CanvasRenderingContext2D
  const oil = { ...dab, medium: 'oil', metallic: true, shape: 'knife' } as const
  line(l, oil, 70, 33, 118, 33)
  line(l, dab, 91, 33, 101, 33)
  paintChanges(l, ctx, 'cold', defaultLight)
  assert.deepEqual(painted.sort((a, b) => a - b), [0, 64, 128])
  painted.length = 0
  line(l, dab, 97, 33, 94, 33)
  paintChanges(l, ctx, 'cold', defaultLight)
  assert.deepEqual(painted, [64])
})

test('wet, empty, stained and metallic pixels sharing a row shade independently', () => {
  const l = new Layer(64, 64)
  const light = { ...defaultLight, depth: 0, shadow: 0 }
  const t = l.touch(0)
  t.raised = true
  t.oil = new Float32Array(4096 * 4)
  l.wake(0, t)
  const paint = (x: number) => {
    const i = offset(x, 63)
    if (x === 60) t.data[i + W] = 0.75
    if (x === 62) t.data.set([0, 1, 0.2, 0.8, 1.3, 0, 1, 0], i)
    if (x === 63) {
      t.data[i + OIL] = 1.5
      t.oil!.set([0.2, 0.5, 1.2, 1], i / 2)
    }
  }
  const pixels = new Uint8ClampedArray(4096 * 4)
  for (let x = 60; x < 64; x++) paint(x)
  renderTile(l, t, 'cold', light, pixels)
  const together = pixels.slice(-16)
  for (let x = 60; x < 64; x++) {
    t.data.fill(0)
    paint(x)
    renderTile(l, t, 'cold', light, pixels)
    const i = (x - 60) * 4
    assert.deepEqual(together.slice(i, i + 4), pixels.slice(-16).slice(i, i + 4))
  }
  assert.deepEqual([...together.slice(4, 8)], [0, 0, 0, 0])
  assert.equal(together[15], 255)
})

test('a drying wash transports pigment to its perimeter and binds it there', () => {
  const l = new Layer(64, 64)
  line(l, { water: 80, size: 42 }, 32, 32, 32, 32)
  const edge = () => {
    let m = 0
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++) {
        const r = Math.hypot(x + 0.5 - 32, y + 0.5 - 32)
        if (r > 17 && r < 24) m += at(l, x, y, M)
      }
    return m
  }
  const before = edge(),
    total = sample(l, M).sum
  for (let i = 0; i < 520 && l.active.size; i++) l.step('cold', level)
  assert.equal(l.active.size, 0)
  assert.equal(sample(l, W).sum, 0)
  assert.ok(edge() > before * 1.25)
  assert.ok(Math.abs(sample(l, BOUND).sum - total) < 0.01)
})

test('a deep pool depins, crosses an oil ridge and continues onto paper', () => {
  const l = new Layer(128, 160)
  line(l, { medium: 'oil', shape: 'flat', size: 18, color: '#dd6330' }, 0, 78, 128, 78)
  const oil = sample(l, OIL).sum
  line(l, { water: 100, size: 32 }, 18, 32, 110, 32)
  const total = sample(l, M).sum
  const tilt = { x: 0, y: 1 }
  l.step('cold', tilt)
  assert.ok(l.runs.every((r) => r.pinning > 0))
  let wetOnOil = false
  for (let i = 0; i < 45; i++) {
    l.step('cold', tilt)
    for (let x = 0; x < 128; x++) if (at(l, x, 78, W) > 0.02 && at(l, x, 78, OIL) > 0.1) wetOnOil = true
  }
  assert.ok(wetOnOil)
  assert.ok(Array.from({ length: 128 }, (_, x) => at(l, x, 105, M)).some((m) => m > 0.02))
  assert.equal(sample(l, OIL).sum, oil)
  assert.ok(Math.abs(sample(l, M).sum - total) < total * 0.00002)
  const drier = new Layer(128, 160)
  line(drier, { water: 25, size: 32 }, 18, 32, 110, 32)
  for (let i = 0; i < 18; i++) drier.step('cold', tilt)
  assert.equal(drier.runs.length, 0)
})

test('watercolor retracts into specks on oil while the oil color stays put', () => {
  const l = new Layer(64, 64)
  line(l, { medium: 'oil', shape: 'knife', size: 64, color: '#dd9c38' }, 0, 32, 64, 32)
  const oil = l.tiles.get(0)!.oil!.slice()
  line(l, { water: 80, size: 42 }, 32, 32, 32, 32)
  const mass = sample(l, M).sum
  for (let i = 0; i < 600 && l.active.size; i++) l.step('cold', level)
  let bare = 0,
    spots = 0
  for (let y = 20; y < 44; y++)
    for (let x = 20; x < 44; x++) {
      const m = at(l, x, y, M)
      if (m < 0.1) bare++
      if (m > 1.15) spots++
    }
  assert.ok(bare > 20 && spots > 20)
  assert.equal(l.active.size, 0)
  assert.deepEqual(l.tiles.get(0)!.oil, oil)
  assert.ok(Math.abs(sample(l, M).sum - mass) < 0.01)
})

test('a deep pool levels over combed oil and breaks into beads as it thins', () => {
  const l = new Layer(128, 64)
  for (let key = 0; key < 2; key++) {
    const tile = l.touch(key)
    tile.oil = new Float32Array(4096 * 4)
    l.wake(key, tile)
    for (let i = 0; i < 4096; i++) {
      const ridge = 0.4 * Math.sin((tile.x + (i & 63)) * 1.1)
      tile.data.set([2.25, 0.6, 0.75, 0.61, 0.4, 0.15, 0, 2 + ridge], i * 8)
    }
  }
  const mass = sample(l, M).sum,
    metal = sample(l, METAL).sum
  const height = (x: number) => at(l, x, 32, W) + at(l, x, 32, OIL)
  const variation = () => {
    const surface = Array.from({ length: 48 }, (_, i) => height(i + 40))
    return Math.max(...surface) - Math.min(...surface)
  }
  assert.ok(variation() > 0.7)
  for (let i = 0; i < 24; i++) l.step('cold', level)
  assert.ok(variation() < 0.08)
  for (let i = 24; i < 120; i++) l.step('cold', level)
  assert.ok(variation() > 0.45)
  assert.ok(Math.abs(sample(l, M).sum - mass) < 0.01)
  assert.ok(Math.abs(sample(l, METAL).sum - metal) < 0.01)
})

test('crossing the same color in oil redirects the actual relief', () => {
  const l = new Layer(128, 128)
  const brush = { medium: 'oil', shape: 'flat', size: 60 } as const
  const across = () => {
    let dx = 0,
      dy = 0
    for (let y = 50; y < 78; y++)
      for (let x = 50; x < 78; x++) {
        const h = at(l, x, y, OIL)
        dx += Math.abs(h - at(l, x + 1, y, OIL))
        dy += Math.abs(h - at(l, x, y + 1, OIL))
      }
    return dx / dy
  }
  line(l, brush, 15, 64, 114, 64)
  assert.ok(across() < 0.3)
  line(l, { ...brush, shape: 'dry' }, 64, 15, 64, 114)
  assert.ok(across() > 2.5)
})

test('smudge moves and mixes existing paint across tiles without adding color', () => {
  const l = new Layer(128, 64)
  const brush = { size: 34, metallic: true, water: 100 }
  line(l, { ...brush, medium: 'oil' }, 48, 32, 48, 32)
  line(l, brush, 48, 32, 48, 32)
  const channels = [W, M, R, G, B, BOUND, METAL, OIL]
  const before = channels.map((k) => sample(l, k))
  line(l, { size: 45, strength: 85, color: '#ffffff' }, 43, 32, 93, 32, 'smudge')
  for (const [i, k] of channels.entries()) {
    const after = sample(l, k)
    assert.ok(after.x > before[i].x + 7)
    assert.ok(Math.abs(after.sum - before[i].sum) < 0.002)
  }
  assert.ok(l.active.has(1))
  assert.ok(l.tiles.get(1)!.oil)
})

test('a long mixed smudge matches individual contacts across tile boundaries', () => {
  const layer = new Layer(256, 128)
  line(layer, { medium: 'oil', size: 65, metallic: true }, 25, 46, 194, 46)
  line(layer, { size: 46, water: 94 }, 21, 85, 229, 85)
  const before = sample(layer, M)
  const s = new Stroke(layer, { ...defaultBrush, medium: 'oil', size: 100 }, 'smudge', 'cold', 99)
  s.to({ x: 32, y: 64, pressure: 1 })
  const preview = s.preview()
  preview.to({ x: 200, y: 64, pressure: 1 })
  preview.finish()
  assert.deepEqual(sample(layer, M), before)
  // Exactly one dab per input, so no tile is reused between dabs.
  for (let i = 1; i <= 16; i++) s.to({ x: 32 + i * 10.5, y: 64, pressure: 1 })
  s.finish()
  assert.deepEqual(preview.layer.active, layer.active)
  assert.equal(preview.layer.tiles.size, layer.tiles.size)
  for (const [key, tile] of layer.tiles) {
    const other = preview.layer.tiles.get(key)!
    for (const field of ['data', 'oil', 'body', 'ground', 'stain'] as const)
      assert.deepEqual(other[field], tile[field])
  }
})

test('forced drying leaves specks even without waiting for a flow tick', () => {
  const l = new Layer(128, 64)
  line(l, { medium: 'oil', shape: 'knife', size: 60 }, 24, 32, 104, 32)
  line(l, { size: 40, water: 100 }, 64, 32, 64, 32)
  const total = sample(l, M).sum
  l.dry()
  assert.equal(sample(l, W).sum, 0)
  assert.ok(Math.abs(sample(l, BOUND).sum - total) < 0.001)
  const center = Array.from({ length: 24 * 24 }, (_, i) => at(l, 52 + (i % 24), 20 + Math.floor(i / 24), M))
  assert.ok(center.filter((m) => m < 0.1).length > 60)
  assert.ok(center.filter((m) => m > 1).length > 60)
})

test('a preview of a moving smudge leaves the underlying wet tiles intact', () => {
  const l = new Layer(128, 64)
  line(l, { size: 48, water: 100 }, 34, 32, 59, 32)
  const before = sample(l, M)
  const s = new Stroke(l, { ...defaultBrush, size: 40 }, 'smudge', 'cold', 99)
  s.to(point)
  const preview = s.preview()
  preview.to({ ...point, x: 88 })
  assert.deepEqual(sample(l, M), before)
  s.to({ ...point, x: 88 })
  assert.ok(sample(l, M).x > before.x)
  for (const [k, t] of l.tiles) assert.deepEqual(t.data, preview.layer.tiles.get(k)!.data)
})

test('a second wet pass feeds a wider drip that travels farther', () => {
  const run = (passes: number) => {
    // Leave room for both fronts to remain on the page after 20 ticks.
    const l = new Layer(160, 320)
    for (let i = 0; i < passes; i++) line(l, { water: 85, size: 38 }, 32, 64, 128, 64)
    for (let i = 0; i < 20; i++) l.step('cold', { x: 0, y: 0.92 })
    return l.runs.find((r) => !r.pinning)!
  }
  const first = run(1),
    second = run(2)
  assert.ok(second.radius > first.radius * 1.25)
  assert.ok(second.y > first.y + 10)
})

test('a local second pass feeds the longest stream on a broad wet edge', () => {
  const l = new Layer(320, 212)
  line(l, { size: 50, water: 86, load: 84 }, 32, 42, 288, 42)
  line(l, { size: 40, water: 96, load: 72 }, 82, 46, 108, 46)
  const mass = sample(l, M).sum
  for (let tick = 0; tick < 20; tick++) l.step('cold', { x: 0, y: 0.87 })
  const moving = l.runs.filter((p) => !p.pinning)
  const local = moving.find((p) => Math.abs(p.originX - 95) < 24)
  const far = moving.filter((p) => p.originX > 165)
  assert.ok(local && far.length)
  assert.ok(local.y > Math.max(...far.map((p) => p.y)) + 5)
  assert.ok(local.volume > Math.max(...far.map((p) => p.volume)) * 1.4)
  assert.ok(Math.abs(sample(l, M).sum - mass) < 0.01)
})

test('downhill transport respects a narrow dry gap at a tile seam', () => {
  function beyond(gap: number, vertical: boolean) {
    const l = new Layer(vertical ? 32 : 80, vertical ? 80 : 32)
    l.phase = vertical ? 1 : 0
    for (let key = 0; key < 2; key++) l.wake(key, l.touch(key))
    for (let y = 0; y < l.height; y++)
      for (let x = 0; x < l.width; x++) {
        const a = l.at(x, y)!.data,
          i = offset(x, y),
          pos = vertical ? y : x
        if (pos >= 54 && (pos < 64 || pos >= 64 + gap)) a[i + W] = 1.7
        if (pos >= 54 && pos < 64) a[i + M] = 1
      }
    // A diagonal tilt splits each parcel between two downstream sites.
    l.step('cold', vertical ? { x: 0, y: 1 } : { x: 0.9, y: -0.4 })
    assert.ok(Math.abs(sample(l, M).sum - 320) < 0.001)
    let mass = 0
    for (let u = 66; u < 72; u++)
      for (let v = 0; v < 32; v++) mass += vertical ? at(l, v, u, M) : at(l, u, v, M)
    return mass
  }
  for (const vertical of [true, false]) {
    assert.ok(beyond(0, vertical) > 1)
    assert.equal(beyond(2, vertical), 0)
  }
})

test('a continuous wet film blooms across a tile seam and a dry sheet keeps the same mark sharp', () => {
  function wash(wet: boolean) {
    const l = new Layer(128, 64)
    if (wet) new Stroke(l, { ...dab, size: 62 }, 'wet', 'cold', 41).to({ x: 62, y: 32, pressure: 1 })
    line(l, { size: 14, water: 96, metallic: true }, 55, 27, 55, 38)
    const initial = sample(l, M).sum
    for (let i = 0; i < 22; i++) l.step('cold', level)
    assert.ok(Math.abs(sample(l, M).sum - initial) < 0.001)
    assert.ok(Math.abs(sample(l, METAL).sum - initial) < 0.001)
    assert.ok(at(l, 55, 32, M) > 0.08)
    let beyond = 0
    for (let y = 18; y < 46; y++) for (let x = 70; x < 86; x++) beyond += at(l, x, y, M)
    return beyond
  }
  assert.equal(wash(false), 0)
  assert.ok(wash(true) > 1)
})

test('fresh water pushes a ring through damp fibers but cannot jump dry gaps or raised oil', () => {
  function rewet(damp: number, barrier?: 'dry' | 'oil', film = 0) {
    const l = new Layer(128, 64)
    // The two matte washes have identical stains. Only one still
    // contains moisture in the paper. A third has a standing film.
    for (const key of [0, 1]) {
      const t = l.touch(key)
      t.raised = true
      t.damp = new Float32Array(4096).fill(damp)
      if (barrier === 'oil') t.oil = new Float32Array(4096 * 4)
      for (let i = 0; i < 4096; i++) {
        t.data.set([film, 0.7, 1.1, 0.53, 0.11, 0.3, film ? 0.19 : 0.7, 0], 8 * i)
        const x = t.x + (i & 63)
        if (x < 61 || x > 65) continue
        if (barrier === 'dry') t.damp[i] = 0
        if (barrier === 'oil') t.data[8 * i + OIL] = 3.6
      }
      if (damp || film) l.wake(key, t)
    }
    const mass = sample(l, M).sum,
      metal = sample(l, METAL).sum
    line(l, dab, 53, 32, 53, 32, 'wet')
    for (let i = 0; i < 28; i++) l.step('cold', level)
    const mean = (inner: number, outer: number) => {
      let pigment = 0,
        count = 0
      for (let y = 32 - outer; y < 32 + outer; y++)
        for (let x = 53 - outer; x < 53 + outer; x++) {
          const r = Math.hypot(x + 0.5 - 53, y + 0.5 - 32)
          if (r < inner || r >= outer) continue
          pigment += at(l, x, y, M)
          count++
        }
      return pigment / count
    }
    let water = 0
    for (let y = 0; y < 64; y++) for (let x = 66; x < 128; x++) water += at(l, x, y, W)
    assert.ok(Math.abs(sample(l, M).sum - mass) < 0.001)
    assert.ok(Math.abs(sample(l, METAL).sum - metal) < 0.001)
    return { center: mean(0, 4), rim: mean(11, 17), water }
  }
  const dry = rewet(0),
    damp = rewet(0.65),
    flooded = rewet(0.04, undefined, 1.4)
  assert.ok(flooded.center < 0.67 && flooded.center > damp.center)
  assert.ok(damp.center < dry.center * 0.7)
  assert.ok(damp.rim > dry.rim + 0.04)
  assert.ok(damp.water > 1)
  assert.equal(dry.water, 0)
  assert.equal(rewet(0.65, 'dry').water, 0)
  assert.equal(rewet(0.65, 'oil').water, 0)
})

test('granulation strength and density change the pigment captured in paper', () => {
  const captured = (granulation: number, grainDensity: number) => {
    const l = new Layer(64, 64)
    line(l, { size: 48, water: 100, granulation, grainDensity }, 32, 32, 32, 32)
    const before = sample(l, M).sum
    for (let i = 0; i < 12; i++) l.step('cold', level)
    const values = Array.from({ length: 24 * 24 }, (_, i) =>
      at(l, 20 + (i % 24), 20 + Math.floor(i / 24), BOUND),
    )
    assert.ok(Math.abs(sample(l, M).sum - before) < 0.01)
    const mean = values.reduce((s, v) => s + v, 0) / values.length
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length
    return { variance, spots: values.filter((v) => v > 0.14).length }
  }
  const smooth = captured(0, 100),
    sparse = captured(90, 25),
    dense = captured(90, 88)
  assert.ok(sparse.variance > smooth.variance * 4)
  assert.ok(dense.spots > sparse.spots * 1.6)
})

test('a loaded edge fans into pre-wetted paper then narrows on the far side', () => {
  const l = new Layer(128, 272)
  line(l, { size: 50, water: 72 }, 0, 136, 128, 136, 'wet')
  line(l, { size: 34, water: 100 }, 18, 32, 112, 32)
  const mass = sample(l, M).sum
  const widths: number[] = []
  for (let i = 0; i < 45; i++) {
    l.step('cold', { x: 0, y: 1 })
    const run = l.runs.find((r) => !r.pinning)
    if (!run) continue
    if (run.y > 70 && run.y < 95) widths[0] = run.radius
    if (run.y > 128 && run.y < 145) widths[1] = Math.max(widths[1] ?? 0, run.radius)
    if (run.y > 182 && run.y < 208) widths[2] = run.radius
  }
  assert.ok(widths[1] > 1.25 * Math.max(widths[0], widths[2]), JSON.stringify(widths))
  assert.ok(Math.abs(sample(l, M).sum - mass) < 0.01)
})

test('the clean palette knife planes oil ridges and preserves paint volume', () => {
  const l = new Layer(128, 128)
  line(l, { medium: 'oil', shape: 'flat', size: 80, thickness: 94 }, 0, 64, 128, 64)
  const total = sample(l, OIL).sum
  function relief() {
    let slope = 0
    for (let y = 48; y < 80; y++)
      for (let x = 40; x < 84; x++) slope += Math.abs(at(l, x, y, OIL) - at(l, x, y + 1, OIL))
    return slope
  }
  const before = relief()
  line(l, { shape: 'knife', size: 58, strength: 83 }, 18, 64, 112, 64, 'smudge')
  assert.ok(relief() < before * 0.25)
  assert.ok(Math.abs(sample(l, OIL).sum - total) < total * 1e-6)
})

test('impasto casts a soft shadow across a seam without staining the neighboring paper', () => {
  const l = new Layer(128, 64),
    oil = l.touch(0)
  oil.oil = new Float32Array(4096 * 4)
  for (let y = 14; y < 50; y++) for (let x = 55; x < 64; x++) oil.data[offset(x, y) + OIL] = 5
  const paper = l.touch(1)
  const alpha = (x: number, depth = 50, shadow = 80) => {
    const pixels = new Uint8ClampedArray(4096 * 4)
    renderTile(l, paper, 'cold', { ...defaultLight, x, y: 0, shadow, depth }, pixels)
    return [64, 69, 81].map((u) => pixels[offset(u, 32) / 2 + 3])
  }
  const [near, far, out] = alpha(-0.93)
  assert.ok(near > far && far > 0)
  assert.equal(out, 0)
  for (const values of [alpha(0.93), alpha(-0.93, 0), alpha(-0.93, 50, 0), alpha(-0.12)])
    assert.deepEqual(values, [0, 0, 0])
  assert.equal(sample(l, M).sum, 0)
  assert.equal(paper.oil, undefined)
})

test('a one-pixel ridge casts a continuous shadow as a low lamp turns', () => {
  const l = new Layer(128, 64),
    oil = l.touch(0),
    paper = l.touch(1)
  oil.oil = new Float32Array(4096 * 4)
  for (let y = 11; y < 47; y++) oil.data[offset(63, y) + OIL] = 4
  function cast(angle: number) {
    const a = (angle * Math.PI) / 180
    const pixels = new Uint8ClampedArray(4096 * 4)
    const light = { ...defaultLight, x: -0.93 * Math.cos(a), y: -0.93 * Math.sin(a), shadow: 85 }
    renderTile(l, paper, 'cold', light, pixels)
    return pixels
  }
  const straight = cast(0)
  let previous = 255
  for (let x = 64; x < 78; x++) {
    const alpha = straight[offset(x, 32) / 2 + 3]
    assert.ok(alpha > 0 && alpha < previous)
    previous = alpha
  }
  const a = cast(-60.25),
    b = cast(-60)
  for (let i = 3; i < a.length; i += 4) assert.ok(Math.abs(a[i] - b[i]) < 12)
})

test('a clear meniscus catches the lamp on its facing lip and loses its glint when dry', () => {
  const l = new Layer(128, 64)
  for (let key = 0; key < 2; key++) l.wake(key, l.touch(key))
  for (let y = 15; y < 48; y++)
    for (let x = 59; x <= 68; x++) l.at(x, y)!.data[offset(x, y) + W] = x === 59 || x === 68 ? 1.3 : 2.2
  const pixels = new Uint8ClampedArray(4096 * 4)
  function lip(u: number, x: number, reflection = 90) {
    renderTile(l, l.at(u, 32)!, 'charcoal', { ...defaultLight, x, y: 0, shadow: 0, reflection }, pixels)
    const i = offset(u, 32) / 2
    return 31 + ((pixels[i] - 31) * pixels[i + 3]) / 255
  }
  assert.ok(lip(59, -0.93) > lip(68, -0.93) + 40)
  assert.ok(lip(68, 0.93) > lip(59, 0.93) + 40)
  assert.equal(lip(59, -0.93, 0), lip(59, 0.93, 0))
  assert.equal(sample(l, M).sum, 0)
  l.dry()
  assert.equal(lip(59, -0.93), 31)
})

test('a highlight travels across a broad oil face without bleaching the whole stroke', () => {
  const l = new Layer(128, 64)
  for (let key = 0; key < 2; key++) {
    const t = l.touch(key)
    t.oil = new Float32Array(4096 * 4)
    for (let i = 0; i < 4096; i++) {
      t.data[i * 8 + OIL] = 2
      t.oil.set([0.18, 0.4, 0.74, 0], 4 * i)
    }
  }
  const pixels = new Uint8ClampedArray(4096 * 4)
  const color = (x: number, u: number) => {
    renderTile(l, l.at(u, 32)!, 'cold', { ...defaultLight, x, y: 0, reflection: 90, shadow: 0 }, pixels)
    const i = offset(u, 32) / 2
    return pixels.slice(i, i + 3)
  }
  assert.ok(color(-0.2, 32)[1] > color(-0.2, 96)[1] + 30)
  assert.ok(color(0.2, 96)[1] > color(0.2, 32)[1] + 30)
  const [r, , b] = color(0, 64)
  assert.ok(r < 255 && r > b + 12)
})

test('metallic color reflects a broad, tinted light on a flat surface', () => {
  const l = new Layer(128, 64)
  line(l, { medium: 'oil', metallic: true, color: '#dfac3c', shape: 'knife', size: 66 }, 0, 32, 128, 32)
  const color = (x: number, reflection: number) => {
    const pixels = new Uint8ClampedArray(4096 * 4)
    renderTile(
      l,
      l.tiles.get(0)!,
      'cold',
      { ...defaultLight, x, y: 0, reflection, shadow: 0, depth: 0 },
      pixels,
    )
    return pixels.slice(offset(32, 32) / 2, offset(32, 32) / 2 + 3)
  }
  const a = color(0.29, 80),
    b = color(-0.95, 80)
  assert.ok(a[1] > b[1] + 65)
  assert.ok(a[0] > a[2] + 65)
  assert.deepEqual(color(0.29, 0), color(-0.95, 0))
})

test('a high metal bank redirects runoff down its slope while a low glaze lets it through', () => {
  function deflection(slope: number, thickness: number) {
    const l = new Layer(160, 192)
    line(
      l,
      { medium: 'oil', shape: 'knife', thickness, metallic: true, size: 18 },
      0,
      88 - slope * 40,
      160,
      88 + slope * 40,
    )
    line(l, { water: 100, size: 32 }, 18, 32, 110, 32)
    const mass = sample(l, M).sum,
      oil = sample(l, OIL).sum
    let drift = 0
    for (let i = 0; i < 21; i++) {
      l.step('cold', { x: 0, y: 1 })
      for (const r of l.runs) if (Math.abs(r.x - r.originX) > Math.abs(drift)) drift = r.x - r.originX
    }
    assert.ok(Math.abs(sample(l, M).sum - mass) < mass * 0.00002)
    assert.equal(sample(l, OIL).sum, oil)
    return drift
  }
  assert.ok(deflection(1, 92) > 12)
  assert.ok(deflection(-1, 92) < -12)
  assert.ok(Math.abs(deflection(1, 12)) < 7)
})

test('polish changes the sharpness of reflected windows without changing oil or matte paint', () => {
  const sheet = new Layer(128, 64)
  line(sheet, { medium: 'oil', shape: 'knife', size: 64, color: '#b7c1cf', metallic: true }, 0, 32, 128, 32)
  const oil = sheet.tiles.get(0)!.oil!.slice()
  const scan = (polish: number, reflection = 85) => {
    const values: number[] = []
    for (const key of [0, 1]) {
      const colors = new Uint8ClampedArray(4096 * 4)
      renderTile(
        sheet,
        sheet.tiles.get(key)!,
        'cold',
        { ...defaultLight, x: 0, y: 0.15, depth: 0, shadow: 0, environment: 'window', polish, reflection },
        colors,
      )
      for (let x = 0; x < 64; x++) values.push(colors[offset(x, 32) / 2 + 1])
    }
    return values.slice(10, -10)
  }
  const contrast = (values: number[]) => Math.max(...values) - Math.min(...values)
  assert.ok(contrast(scan(100)) > contrast(scan(9)) + 40)
  assert.deepEqual(scan(10, 0), scan(100, 0))
  assert.deepEqual(sheet.tiles.get(0)!.oil, oil)
})

test('drip size, reach, drying and closing the outlets affect the film independently', () => {
  function process(override: Partial<typeof defaultWater>) {
    const l = new Layer(128, 230)
    line(l, { water: 93, size: 36 }, 22, 47, 107, 47)
    const settings = { ...defaultWater, ...override }
    for (let i = 0; i < 18; i++) l.step('cold', { x: 0, y: 0.88 }, settings)
    const run = l.runs.find((p) => !p.pinning)
    return { water: sample(l, W).sum, run }
  }
  assert.ok(process({ dripSize: 80 }).run!.radius > process({ dripSize: 24 }).run!.radius * 1.3)
  assert.ok(process({ dripLength: 88 }).run!.y > process({ dripLength: 15 }).run!.y + 16)
  const fast = process({ drips: false, drying: 100 })
  assert.equal(fast.run, undefined)
  assert.ok(fast.water < process({ drips: false, drying: 9 }).water)
})

test('separate tufts pick up metallic oil and release it downstream', () => {
  const carried = (pickup: number) => {
    const l = new Layer(192, 64)
    const brush = { medium: 'oil', shape: 'flat', size: 32, load: 74 } as const
    line(l, { ...brush, metallic: true, color: '#dea445' }, 64, 0, 64, 64)
    line(l, { ...brush, pickup, color: '#2c797c' }, 4, 32, 184, 32)
    return l.at(94, 32)!.oil![(offset(94, 32) >> 1) + 3]
  }
  assert.equal(carried(0), 0)
  assert.ok(carried(88) > 0.15)
})

test('tip colors use saved optical densities and collapse to the carried mean for dot tools and tubes', () => {
  const middle = Math.log(2)
  const tip = [middle, 0, middle, .5, 90, 0, 0, 255, 0, 0, 90, 0] as const
  const across = [{ color: '#23ffff', metal: 1 }, { color: '#ffff23', metal: 0 }]
  const mean = [{ color: '#80ff80', metal: .5 }]
  assert.deepEqual(residueProfile([...tip], 'round'), across)
  assert.deepEqual(residueProfile([...tip], 'knife'), across)
  for (const tool of ['tube', 'spray', 'stipple'] as const)
    assert.deepEqual(residueProfile([...tip], tool), mean)
  assert.deepEqual(residueProfile([middle, 0, middle, .5], 'flat'), mean)
  assert.deepEqual(residueProfile([0, 0, 0], 'wash'), [{ color: '#ffffff', metal: 0 }])
})

test('only the hairs crossing wet blue carry its pigment and flakes through a lift and resize', () => {
  for (const medium of ['oil', 'watercolor'] as const) {
    const l = new Layer(256, 208)
    const brush = { ...defaultBrush, medium, size: 64, drag: 0, color: '#ffdc12' }
    line(l, { medium, size: 20, color: '#2957ce', metallic: true }, 82, 45, 128, 45)
    const s = new Stroke(l, brush, 'paint', 'cold', 504)
    s.to({ x: 14, y: 64, pressure: 1 })
    s.to({ x: 168, y: 64, pressure: 1 })
    s.finish()
    const profile = residueProfile(s.residue!, brush.shape)
    assert.equal(profile.length, medium === 'watercolor' ? 16 : 64)
    const near = profile[Math.floor(profile.length * .2)]
    const far = profile[Math.floor(profile.length * .8)]
    assert.ok(near.metal > .1)
    assert.equal(far.metal, 0)
    assert.notEqual(near.color, far.color)
    const next = new Stroke(l, { ...brush, size: 46 }, 'paint', 'cold', 505, s.residue)
    next.to({ x: 24, y: 168, pressure: 1 })
    next.to({ x: 236, y: 168, pressure: 1 })
    next.finish()

    // The yellow has zero red absorption and no flakes. Allow a trace
    // on the far side from liquid shared between neighboring hairs.
    for (const k of [R, METAL]) {
      const signal = (x: number, y: number) => {
        let sum = 0
        for (let row = y - 5; row <= y + 5; row++) {
          sum += medium === 'watercolor'
            ? at(l, x, row, k) / at(l, x, row, M)
            : l.at(x, row)!.oil![(offset(x, row) >> 1) + k - R]
        }
        return sum / 11
      }
      assert.ok(signal(153, 45) > 0.15)
      assert.ok(Math.abs(signal(153, 83)) < 1e-6)
      assert.ok(signal(32, 154) > 0.05)
      assert.ok(Math.abs(signal(32, 182)) < 1e-6)
      assert.ok(signal(221, 154) < signal(32, 154) * 0.25)
    }
  }
})

test('a limited oil load runs down over distance and a fresh stroke reloads', () => {
  const l = new Layer(300, 64)
  const brush = { medium: 'oil', shape: 'flat', size: 28, load: 77, limited: true } as const
  line(l, brush, 12, 16, 288, 16)
  const start = at(l, 29, 16, OIL)
  assert.ok(start > 1 && at(l, 265, 16, OIL) < start * 0.21)
  line(l, brush, 242, 48, 285, 48)
  assert.ok(at(l, 260, 48, OIL) > start * 0.5)
})

test('a dirty brush carries a metallic fraction into ordinary paint', () => {
  const l = new Layer(128, 64)
  const pen = new Stroke(l, { ...dab, dirty: true, metallic: true }, 'paint', 'cold', 1)
  pen.to(point)
  const next = new Stroke(l, { ...dab, dirty: true }, 'paint', 'cold', 2, pen.residue)
  next.to({ ...point, x: 95 })
  const fraction = at(l, 95, 31, METAL) / at(l, 95, 31, M)
  assert.ok(fraction > 0.1 && fraction < 0.8)
})

test('watercolor picks up a wet edge on the leading hairs and releases the stain as it travels', () => {
  function trace(end: number, dry: boolean, dirty = true) {
    const l = new Layer(320, 140)
    line(l, { ...dab, size: 64, metallic: true }, 128, 2, 128, 64)
    if (dry) l.dry()
    const brush = { ...dab, size: 26, color: '#ffdc12', dirty }
    const pen = new Stroke(l, brush, 'paint', 'cold', 43)
    pen.to({ x: 10, y: 32, pressure: 1 })
    pen.to({ x: end, y: 32, pressure: 1 })
    pen.finish()
    const next = new Stroke(l, brush, 'paint', 'cold', 47, pen.residue)
    next.to({ x: 30, y: 109, pressure: 1 })
    next.to({ x: 298, y: 109, pressure: 1 })
    next.finish()
    const fraction = (x: number) => at(l, x, 109, METAL) / at(l, x, 109, M)
    return [fraction(30), fraction(80), fraction(265)]
  }
  const [start, middle, end] = trace(128, false)
  assert.ok(start > 0.25 && middle < start * 0.6 && end < 0.01)
  assert.ok(trace(128, true)[0] < start * 0.7)
  assert.ok(trace(94, false)[0] > 0.05)
  assert.deepEqual(trace(128, false, false), [0, 0, 0])
})

test('a moving knife displaces water and loose pigment across a seam without erasing them', () => {
  const l = new Layer(128, 72)
  line(l, { size: 40, water: 93, load: 85 }, 28, 36, 86, 36)
  const water = sample(l, W),
    loose = sample(l, M).sum - sample(l, BOUND).sum
  line(l, { medium: 'oil', shape: 'knife', size: 39, metallic: true }, 12, 36, 118, 36)
  assert.ok(sample(l, W).x > water.x + 2)
  assert.ok(Math.abs(sample(l, W).sum - water.sum) < 0.01)
  assert.ok(Math.abs(sample(l, M).sum - sample(l, BOUND).sum - loose) < 0.01)
  assert.equal(sample(l, METAL).sum, 0)
})

test('rivulets carry granulation onto previously bare paper', () => {
  function sites(granulation: number) {
    const l = new Layer(96, 170)
    line(l, { size: 48, water: 97, granulation, grainDensity: 78, metallic: true }, 15, 36, 82, 32)
    const mass = sample(l, METAL).sum
    for (let i = 0; i < 24; i++) l.step('cold', { x: 0, y: 1 })
    assert.ok(Math.abs(sample(l, METAL).sum - mass) < 0.005)
    let sum = 0
    for (let y = 100; y < 148; y++)
      for (let x = 0; x < 96; x++) sum += l.at(x, y)?.traps?.[offset(x, y) >> 3] ?? 0
    return sum
  }
  assert.equal(sites(0), 0)
  assert.ok(sites(97) > 100)
})

test('drying the middle of a rivulet disconnects the head from its original pool', () => {
  const l = new Layer(128, 300)
  line(l, { size: 42, water: 99 }, 22, 36, 103, 36)
  const tilt = { x: 0, y: 1 }
  for (let i = 0; i < 21; i++) l.step('cold', tilt)
  const run = l.runs.find((r) => r.y > 130)!
  assert.ok(run)
  // Split the cut across the seam so both adjacent 8 px pools stay wet.
  line(l, { size: 4 }, 0, 128, 128, 128, 'dry')
  l.step('cold', tilt)
  assert.ok(!l.runs.some((p) => p.originY === run.originY && p.originX === run.originX && p.y > 130))
  assert.ok(at(l, run.x, run.y, M) > 0)
})

test('an in-place squeeze keeps the peak without restamping on every sample', () => {
  for (const [medium, shape] of [['watercolor', 'round'], ['oil', 'knife'], ['oil', 'stipple']] as const) {
    const mass = (...pressures: number[]) => {
      const l = new Layer(128, 64)
      const s = new Stroke(l, { ...dab, medium, shape, size: 42 }, 'paint', 'cold', 2)
      for (const pressure of pressures) s.to({ ...point, pressure })
      s.finish()
      return sample(l, medium === 'oil' ? OIL : M).sum
    }
    const full = mass(0.12, 0.5, 1, 0.12)
    assert.ok(full > 2 * mass(0.12))
    assert.equal(full, mass(0.12, 0.5, 1, 1, 1))
    assert.ok(Math.abs(full / mass(1) - 1) < 0.15)
  }
  const s = new Smoother()
  s.pull(point, 45)
  assert.equal(s.pull({ ...point, x: 63, pressure: 0.1 }, 45).pressure, 0.1)
})

test('smudge can target the wet wash or the mobile oil independently', () => {
  for (const target of ['wash', 'oil'] as const) {
    const l = new Layer(128, 64)
    line(l, { medium: 'oil', size: 32 }, 40, 32, 40, 32)
    line(l, { size: 24 }, 40, 32, 40, 32)
    const start = [sample(l, M), sample(l, OIL)]
    line(l, { medium: 'oil', target, size: 46, strength: 90 }, 36, 32, 88, 32, 'smudge')
    const end = [sample(l, M), sample(l, OIL)]
    const moved = target === 'oil' ? 1 : 0
    assert.ok(end[moved].x > start[moved].x + 5)
    assert.deepEqual(end[1 - moved], start[1 - moved])
  }
})

test('Lift favors loose pigment, keeps a stain and leaves relief alone', () => {
  function remaining(state: 'wet' | 'dry' | 'rewet') {
    const l = new Layer(64, 64)
    line(l, { size: 30 }, 32, 32, 32, 32)
    if (state !== 'wet') l.dry()
    if (state === 'rewet') line(l, { size: 54 }, 10, 32, 54, 32, 'wet')
    const before = sample(l, M).sum
    line(l, { size: 54, strength: 90 }, 10, 32, 54, 32, 'lift')
    return sample(l, M).sum / before
  }
  const wet = remaining('wet'), dry = remaining('dry'), rewet = remaining('rewet')
  assert.ok(wet < dry && dry > 0.4 && dry < 0.95)
  assert.ok(rewet > 0 && rewet < dry)
  const oil = new Layer(64, 64)
  line(oil, { medium: 'oil' }, 25, 30, 39, 30)
  const start = sample(oil, OIL)
  line(oil, { size: 52, strength: 100 }, 10, 32, 54, 32, 'lift')
  assert.deepEqual(sample(oil, OIL), start)
})

test('Dry and Erase respect partial strength across overlapping contacts', () => {
  for (const tool of ['dry', 'erase'] as const) {
    const l = new Layer(128, 64)
    line(l, { size: 36 }, 45, 32, 80, 32)
    const water = at(l, 64, 32, W), pigment = at(l, 64, 32, M)
    assert.ok(water > 0 && pigment > 0)
    line(l, { size: 42, power: 25 }, 32, 32, 96, 32, tool)
    assert.ok(Math.abs(at(l, 64, 32, W) / water - 0.75) < 0.00001)
    assert.ok(Math.abs(at(l, 64, 32, M) / pigment - (tool === 'dry' ? 1 : 0.75)) < 0.00001)
  }
})

test('a pen lead-in from beyond the paper paints up to the edge without wrapping', () => {
  const l = new Layer(128, 64)
  line(l, { medium: 'oil', shape: 'knife', size: 28 }, 64, 84, 61, 26)
  assert.ok(at(l, 64, 63, OIL) > 0)
  assert.ok([...l.tiles.values()].every(t => t.x >= 0 && t.x < 128 && t.y === 0))
})
