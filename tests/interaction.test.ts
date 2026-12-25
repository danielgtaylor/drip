import test from 'node:test'
import assert from 'node:assert/strict'
import { projectAccept } from '../src/filenames.ts'
import { BrushPressure, FingerRange, strokeTool, type PressureSettings } from '../src/pressure.ts'
import { visibleCrop, exposed, changed, tileWindow, pansCanvas, transformView } from '../src/viewport.ts'
import { tiltDegrees, tiltFromHandle, tiltHandle, withTilt } from '../src/tilt.ts'

test('gentle tilts get more dial travel and round-trip with their direction intact', () => {
  assert.equal(tiltDegrees(tiltFromHandle(0, 0)), 0)
  assert.equal(tiltDegrees(tiltFromHandle(0.5, 0)), 11.3)
  assert.equal(tiltDegrees(tiltFromHandle(-1, 1)), 90)
  assert.deepEqual(withTilt({ x: 0, y: 0 }, 10), { x: 0, y: 10 / 90 })
  for (const degrees of [0.1, 1.5, 10, 25, 90]) {
    const v = withTilt({ x: -3, y: 4 }, degrees)
    const handle = tiltHandle(v)
    const result = tiltFromHandle(handle.x, handle.y)
    assert.equal(tiltDegrees(result), degrees)
    assert.ok(Math.abs(result.x - v.x) < 1e-12 && Math.abs(result.y - v.y) < 1e-12)
  }
})

test('only iOS, including an iPad posing as a Mac, opens the picker without a file filter', () => {
  const agent = (userAgent: string, platform: string, maxTouchPoints: number) =>
    projectAccept({ userAgent, platform, maxTouchPoints })
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'
  assert.equal(agent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5), undefined)
  assert.equal(agent('Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)', 'iPad', 5), undefined)
  assert.equal(agent(mac, 'MacIntel', 5), undefined)
  assert.match(agent(mac, 'MacIntel', 0)!, /\.drip/)
  assert.match(agent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32', 10)!, /\.drip/)
})

test('the eraser end erases for its own stroke while the tip and barrel keep the tool', () => {
  const pen = (button: number, buttons: number, pointerType = 'pen') => ({ pointerType, button, buttons })
  for (const tool of ['paint', 'smudge', 'mask', 'erase', 'sample'] as const) {
    assert.equal(strokeTool(tool, pen(0, 1)), tool)
    assert.equal(strokeTool(tool, pen(2, 2)), tool)
    assert.equal(strokeTool(tool, pen(5, 32)), 'erase')
    assert.equal(strokeTool(tool, pen(0, 33)), 'erase')
    assert.equal(strokeTool(tool, pen(5, 32, 'mouse')), tool)
  }
  // Holding Space to move the canvas still moves it.
  assert.equal(strokeTool('pan', pen(5, 32)), 'pan')
})

const at = (clientX: number, timeStamp: number) => ({ clientX, clientY: 40, timeStamp })
const auto: PressureSettings = { mode: 'auto', firmness: 65, manual: false }
const mouse = (x: number, t: number) => ({ ...at(x, t), pointerType: 'mouse', pressure: 0.5 })
const finger = (size: number, t: number, x = 0) =>
  ({ ...at(x, t), pointerType: 'touch', width: size, height: size })

test('starting firmness, speed taper and resampling are independent of canvas scale', () => {
  function draw(speed: boolean, interval: number, velocity: number) {
    const pressure = new BrushPressure(at(0, 0), { ...auto, mode: speed ? 'speed' : 'fixed' }, new FingerRange())
    assert.equal(pressure.value, 0.65)
    for (let t = interval; t <= 160; t += interval) pressure.sample(at(t * velocity, t))
    return pressure.value
  }
  assert.equal(draw(false, 8, 2), 0.65)
  assert.ok(draw(true, 16, 0.08) > 0.85)
  for (const speed of [0.4, 0.65, 0.9]) assert.equal(draw(true, 16, speed), 0.65)
  assert.ok(draw(true, 16, 1) > 0.6)
  assert.ok(draw(true, 16, 1.5) < 0.2)
  assert.ok(Math.abs(draw(true, 4, 1.25) - draw(true, 16, 1.25)) < 0.02)
})

test('speed holds custom firmness until a flick and recovers on a normal stroke', () => {
  const tip = new BrushPressure(mouse(0, 0), { ...auto, firmness: 80 }, new FingerRange())
  let t = 0, x = 0
  function stroke(dx: number, count: number) {
    for (let i = 0; i < count; i++) tip.sample(mouse(x += dx, t += 8))
    return tip.value
  }
  assert.equal(stroke(6, 12), 0.8)
  assert.ok(stroke(16, 8) < 0.2)
  assert.ok(stroke(6, 12) > 0.76)
})

test('pinch has first refusal and an established mark can be adjusted without changing the next stroke', () => {
  const settings = { ...auto, manual: true, firmness: 68 }
  const pressure = new BrushPressure(at(100, 0), settings, new FingerRange())
  assert.equal(pressure.established(40), false)
  pressure.sample(at(112, 32))
  assert.equal(pressure.hasPath, true)
  assert.equal(pressure.established(40), true)
  pressure.beginAdjustment()
  pressure.adjust(0.8)
  assert.equal(pressure.sample(at(130, 40)), 1)
  pressure.adjust(-0.8)
  assert.equal(pressure.sample(at(131, 90)), 0.05)
  pressure.beginAdjustment()
  pressure.adjust(0.45)
  assert.equal(pressure.sample(at(210, 112)), 0.5)
  const next = new BrushPressure(at(20, 500), settings, new FingerRange())
  assert.equal(next.value, 0.68)
  assert.ok(next.established(750))
  assert.equal(next.hasPath, false)
})

test('two-finger pan and pinch keep the same canvas point beneath the moving midpoint', () => {
  const view = { x: 20, y: -40, zoom: 2 }
  const origin = { x: 80, y: 60 }
  const to = { x: 70, y: 110 }
  assert.deepEqual(transformView(view, origin, to, 1), { x: 10, y: 10, zoom: 2 })
  for (const factor of [0.01, 0.8, 1.5, 10]) {
    const next = transformView(view, origin, to, factor)
    assert.ok(next.zoom >= 0.25 && next.zoom <= 10)
    for (const k of ['x', 'y'] as const)
      assert.equal((to[k] - next[k]) / next.zoom, (origin[k] - view[k]) / view.zoom)
  }
})

test('trackpad scrolling pans while pinch and conventional wheel notches zoom', () => {
  const e = { deltaMode: 0, deltaX: 0, deltaY: 13, ctrlKey: false, metaKey: false }
  assert.ok(pansCanvas(e))
  assert.ok(pansCanvas({ ...e, deltaX: -21, deltaY: 0 }))
  assert.ok(pansCanvas({ ...e, deltaY: 100 }, true))
  assert.equal(pansCanvas(e, false), false)
  assert.equal(pansCanvas({ ...e, ctrlKey: true }, true), false)
  assert.equal(pansCanvas({ ...e, metaKey: true }), false)
  assert.equal(pansCanvas({ ...e, deltaMode: 1 }), false)
  assert.equal(pansCanvas({ ...e, deltaY: -120 }), false)
})

test('finger roll calibrates from changing contact, then follows size independently of speed', () => {
  const range = new FingerRange()
  const p = new BrushPressure(finger(12, 0), auto, range)
  assert.equal(p.press(0.9, 8), undefined)
  assert.ok(p.sample(finger(26, 80)) > 0.95)
  assert.equal(p.source, 'Finger size')
  assert.ok(p.sample(finger(12, 160)) < 0.12)
  const light = p.value
  assert.equal(p.sample(finger(1, 180)), light)
  // A thumb landing at the start of a pinch can't widen the learned range.
  new BrushPressure(finger(62, 0), auto, range)
  const fast = new BrushPressure(finger(26, 0), auto, range)
  assert.equal(fast.value, 1)
  assert.equal(fast.sample(finger(26, 16, 120)), 1)
  assert.ok(fast.sample({ ...finger(9, 116), height: 16 }) < 0.12) // same area as 12 × 12
  assert.ok(fast.sample(finger(1, 200), finger(26, 200)) > 0.94)
  const fixed = new BrushPressure(finger(26, 0), { ...auto, mode: 'fixed' }, range)
  assert.equal(fixed.sample(finger(9, 60)), 0.65)
  const speed = new BrushPressure(finger(26, 0), { ...auto, mode: 'speed' }, range)
  assert.ok(speed.sample(finger(24, 100, 200)) < 0.2)
})

test('a binary mouse, missing geometry or a constant or noisy touch patch uses speed', () => {
  for (const point of [mouse, ...[0, 1, 14, NaN, Infinity].map(size =>
    (x: number, t: number) => finger(size + (t % 32 ? 0.2 : 0), t, x))]) {
    const pressure = new BrushPressure(point(0, 0), auto, new FingerRange())
    for (let t = 16; t <= 192; t += 16) pressure.sample(point(t * 2, t))
    assert.equal(pressure.source, 'Speed')
    assert.ok(pressure.value < 0.18)
  }
})

test('force changes can arrive without motion and never bleed into the next drag', () => {
  const range = new FingerRange()
  const p = new BrushPressure(mouse(0, 0), auto, range, 0)
  assert.ok(p.value < 0.06)
  assert.ok(p.press(0.9, 50)! > 0.9)
  assert.equal(p.source, 'Force Touch')
  const held = p.value
  assert.equal(p.sample(mouse(300, 200)), held)
  for (const bad of [NaN, -1, 1.1]) assert.equal(p.press(bad, 240), undefined)
  assert.equal(p.value, held)
  assert.ok(p.press(0.1, 260)! < 0.2)
  const next = new BrushPressure(mouse(50, 280), auto, range)
  assert.equal(next.source, 'Speed')
  assert.equal(next.value, 0.65)
  const silent = new BrushPressure(mouse(0, 0), auto, range, null)
  assert.ok(silent.sample(mouse(2, 100)) > 0.8)
  assert.equal(silent.source, 'Speed')
  for (const mode of ['fixed', 'speed'] as const) {
    const off = new BrushPressure(mouse(0, 0), { ...auto, mode }, range, 0)
    assert.equal(off.press(1, 50), undefined)
    assert.equal(off.value, 0.65)
  }
  const manual = new BrushPressure(mouse(0, 0), { ...auto, manual: true }, range, 1)
  manual.beginAdjustment()
  const value = manual.adjust(-0.4)
  assert.equal(manual.press(0.1, 70), undefined)
  assert.equal(manual.sample(mouse(40, 120)), value)
})

test('zoom covers a fractional viewport, respects the output budget and pads CPU tiles for shadows', () => {
  const screen = { left: 0, top: 65, width: 820, height: 612 }
  const art = { left: -915.2, top: -473.6, width: 3600, height: 2400 }
  const crop = visibleCrop(1800, 1200, art, screen, 2, 4e6)!
  assert.equal(crop.scale, 4)
  assert.ok(crop.x <= 1830.4 && crop.x + crop.w >= 3470.4)
  assert.ok(crop.y <= 1077.2 && crop.y + crop.h >= 2301.2)
  assert.equal(visibleCrop(1800, 1200, art, screen, 2, 1e6)?.scale, 2)
  assert.equal(visibleCrop(1800, 1200, art, screen, 1, 1e5), undefined)
  assert.equal(visibleCrop(1800, 1200, { ...art, left: 999 }, screen, 2, 4e6), undefined)
  const tiles = tileWindow(29, 19, crop)
  assert.ok(tiles.left * 64 <= crop.x / 4 - 40)
  assert.ok(tiles.right * 64 >= (crop.x + crop.w) / 4 + 40)
  assert.ok(tiles.keys.length < 29 * 19)
})

test('diagonal pans shade each newly exposed pixel once, including reversals and jumps', () => {
  const w = 17,
    h = 14
  for (const dx of [-23, -2, 0, 6, 17])
    for (const dy of [-13, 0, 4, 17]) {
      const areas = exposed({ x: 50, y: 70 }, 50 + dx, 70 + dy, w, h)
      assert.ok(areas.length <= 2)
      for (let y = 70 + dy; y < 70 + dy + h; y++)
        for (let x = 50 + dx; x < 50 + dx + w; x++) {
          const count = areas.filter(([a, b, u, v]) => x >= u && x < u + a && y >= v && y < v + b).length
          assert.equal(count, Number(x < 50 || x >= 50 + w || y < 70 || y >= 70 + h))
        }
    }
})

test('a changed rectangle redraws its surroundings within the crop and nothing beyond', () => {
  const crop = { x: 101, y: 60, w: 640, h: 384, scale: 2 }
  assert.deepEqual(changed(crop, [100, 90, 130, 111]), [[84, 66, 188, 168]])
  assert.deepEqual(changed(crop, [0, 0, 60, 40]), [[31, 32, 101, 60]])
  assert.deepEqual(changed(crop, [0, 0, 1800, 1200]), [[640, 384, 101, 60]])
  assert.deepEqual(changed(crop, [0, 0, 44, 1200]), [])
})
