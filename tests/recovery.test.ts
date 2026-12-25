import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { externalScriptError, remainingHistory, serializeProject } from '../src/recovery.ts'
import { defaultBrush, defaultLight, type Brush } from '../src/materials.ts'
import { N, OIL, offset } from '../src/paint.ts'
import { Studio, playback, replayWork, restore, validate, type Command, type Project } from '../src/studio.ts'
import { longVideo, timelapseLength, videoTypes } from '../src/video.ts'

test('only faults attributable to other scripts can leave autosave running', () => {
  const page = new URL('https://drip.test/')
  const app = 'https://drip.test/assets/app.js'
  const addon = 'safari-web-extension://helper/content.js'
  assert.equal(externalScriptError(page, {}, addon), true)
  assert.equal(externalScriptError(page, { stack: 'fn@' + addon + ':10:8' }), true)
  assert.equal(externalScriptError(page, { stack: 'Error\n    at run (https://other.test/a.js:1:3)' }), true)
  assert.equal(externalScriptError(page, { stack: 'Error: failed to read https://other.test/a.js:1:3' }), false)
  assert.equal(externalScriptError(page, { stack: 'at ' + addon + ':1:2\n    at ' + app + ':10:9' }), false)
  assert.equal(externalScriptError(page, { stack: 'fn@' + app + ':2:3' }, addon), false)
  assert.equal(externalScriptError(page, { stack: 'fn@' + addon + ':1:8' }, app), false)
  assert.equal(externalScriptError(page, {}, app), false)
  assert.equal(externalScriptError(page, { stack: 'fn@file:///studio.html:1:8' }), false)
  assert.equal(externalScriptError(page, null), false)
})

const snapshot: Project = {
  version: 1,
  spec: { name: 'Study', sample: false, width: 128, height: 128, paper: 'cold' },
  log: [
    {
      command: { kind: 'stroke', brush: defaultBrush, tool: 'paint', seed: 12 },
      layer: 1,
      events: [
        [32, 40, 1, 0],
        [16, 0, 0.4],
      ],
    },
  ],
  selection: 1,
  light: defaultLight,
  tilt: { x: 0, y: 0.4 },
}

test('autosave reuses completed strokes while recording flow, undo branches and pending input', () => {
  const doc = structuredClone(snapshot)
  const check = () => assert.deepEqual(JSON.parse(serializeProject(doc)), JSON.parse(JSON.stringify(doc)))
  doc.spec.name = 'Lake “日” "log":[]'
  check()
  doc.log.push({ command: { kind: 'dry' }, layer: 1, events: [] })
  check()
  const first = serializeProject(doc)
  // Undo and resume the clock, then paint again before the next save.
  doc.log.pop()
  doc.log[0].events[1][0]++
  doc.log.push(structuredClone(snapshot.log[0]))
  check()
  doc.log[1].events.push([85, 40, 0.6, 90])
  doc.log[1].gpu = true
  check()
  doc.tilt.y = 0.25
  doc.rinsed = true
  check()
  assert.equal(JSON.parse(first).log[0].events[1][0], 16)
  doc.log.length = 0
  check()
})

test('resume plays just the additional water steps and new strokes', () => {
  const current = structuredClone(snapshot)
  current.spec.name = 'Renamed'
  current.light.shadow = 73
  assert.deepEqual(remainingHistory(snapshot, current), { extra: [], entries: [] })
  current.log[0].events[1][0] += 3
  current.log[0].events.push([8, 0.5, 0])
  current.log.push({ command: { kind: 'dry' }, layer: 1, events: [] })
  assert.deepEqual(remainingHistory(snapshot, current), {
    extra: [
      [3, 0, 0.4],
      [8, 0.5, 0],
    ],
    entries: [current.log[1]],
  })
})

test('snapshots cannot jump over edits, undo, or an unfinished stroke', () => {
  const check = (change: (doc: Project) => void) => {
    const p = structuredClone(snapshot)
    change(p)
    assert.equal(remainingHistory(snapshot, p), undefined)
  }
  check((p) => (p.spec.paper = 'linen'))
  check((p) => p.log[0].events[1][0]--)
  check((p) => (p.log[0].events[1][2] = 0.6))
  check((p) => p.log[0].events[0][0]++)
  check((p) => p.log[0].events.push([50, 72, 1, 10]))
  check((p) => p.log[0].events.push([50, 72, 1, 10, -19, 27]))
  check((p) => p.log.pop())
})

test('a resumed wash keeps each set of water controls with its own clock ticks', () => {
  const saved = structuredClone(snapshot)
  saved.log[0].events.push([7, 0, 0.4, 62, 24, 53, 72, -1])
  const current = structuredClone(saved)
  current.log[0].events[2][0] += 3
  current.log[0].events.push([6, 0, 0.4, 62, 24, 53, 72, 85])
  assert.deepEqual(remainingHistory(saved, current)?.extra, [
    [3, 0, 0.4, 62, 24, 53, 72, -1],
    [6, 0, 0.4, 62, 24, 53, 72, 85],
  ])
  current.log[0].events[2][3] = 61
  assert.equal(remainingHistory(saved, current), undefined)
})

// These checks exercise real history and stroke data. They need only the
// paper setup calls from the canvas, without a browser or a render pass.
async function withSheet(run: (sheet: Studio) => void | Promise<void>) {
  const keys = ['document', 'ImageData'] as const
  const original = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k))
  const ctx = { createPattern() {}, fillRect() {}, putImageData() {} }
  try {
    Object.assign(globalThis, {
      document: { createElement: () => ({ getContext: () => ctx }) },
      ImageData: class {},
    })
    await run(new Studio(snapshot.spec))
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) Object.defineProperty(globalThis, k, original[i]!)
      else Reflect.deleteProperty(globalThis, k)
    })
  }
}

test('rinse clears the whole stained tip without a history entry or a change to recorded marks', () =>
  withSheet(async sheet => {
    const brush = { ...defaultBrush, medium: 'oil' as const, shape: 'flat' as const, size: 26 }
    const mark = (y: number, split?: string) => {
      sheet.act({ kind: 'stroke', tool: 'paint', brush: { ...brush, split }, seed: 410 })
      sheet.draw({ x: 20, y, pressure: 1 })
      sheet.draw({ x: 110, y, pressure: 1 })
      sheet.finish()
    }
    mark(23, '#ffdc12')
    const stain = sheet.residue
    assert.ok(stain && stain.length > 4)
    mark(64)
    sheet.rinse()
    mark(106)
    assert.equal(sheet.count, 3)
    assert.equal(sheet.history.length, 3)
    const [, dirty, clean] = sheet.log.map(e => e.command)
    assert.ok(dirty.kind === 'stroke' && dirty.residue === stain)
    assert.ok(clean.kind === 'stroke' && clean.brush.dirty && !clean.residue)
    const doc = JSON.parse(JSON.stringify(sheet.project))
    validate(doc)
    const copy = await restore(doc)
    for (const [k, t] of sheet.current.layer.tiles)
      assert.deepEqual(copy.current.layer.tiles.get(k)?.oil, t.oil)
    await sheet.undo()
    assert.equal(sheet.residue, undefined)
    await sheet.redo()
    assert.ok(sheet.residue)
    doc.log[1].command.residue[4] = 256
    assert.throws(() => validate(doc), /Invalid brush/)
  }))

test('pickup only carries a finite striped load through a lift, history, save and rinse', () =>
  withSheet(async sheet => {
    const brush = { ...defaultBrush, medium: 'oil' as const, shape: 'flat' as const, size: 16,
      pickup: 0, drag: 0, dirty: false, color: '#ef3723' }
    const empty = { ...brush, size: 36, load: 0, pickup: 84, color: '#ff00ff', split: '#00ff00' }
    const stroke = (x: number, end: number, y: number, b: Brush = empty) => {
      sheet.act({ kind: 'stroke', tool: 'paint', brush: b, seed: 712 })
      sheet.draw({ x, y, pressure: 1 })
      sheet.draw({ x: end, y, pressure: 1 })
      sheet.finish()
    }
    const layer = sheet.current.layer
    const mass = () => {
      let v = 0
      for (const t of layer.tiles.values())
        for (let i = OIL; i < 8 * N; i += 8) v += t.data[i]
      return v
    }
    const held = () => sheet.oilLoad?.reduce((sum, v, i) => sum + (i % 7 ? 0 : v), 0) ?? 0
    stroke(10, 46, 33, brush)
    stroke(10, 46, 51, { ...brush, metallic: true, color: '#1672df' })
    const initial = mass()
    stroke(15, 40, 42)
    const tip = sheet.oilLoad, amount = held()
    assert.ok(tip && amount > 0 && Math.abs(initial - mass() - amount) < .001)
    stroke(74, 118, 42)
    assert.ok(held() < amount && held() > 0 && Math.abs(initial - mass() - held()) < .001)
    const color = (y: number, c: number) => layer.at(79, y)!.oil![(offset(79, y) >> 1) + c]
    assert.ok(color(33, 0) < color(33, 2) && color(51, 0) > color(51, 2))
    assert.ok(color(33, 3) < .01 && color(51, 3) > .99)
    const left = sheet.oilLoad
    await sheet.undo()
    assert.deepEqual(sheet.oilLoad, tip)
    assert.ok(Math.abs(initial - mass() - amount) < .001)
    await sheet.redo()
    assert.deepEqual(sheet.oilLoad, left)
    const doc = JSON.parse(JSON.stringify(sheet.project))
    const copy = await restore(doc)
    assert.deepEqual(copy.oilLoad, left)
    for (const [k, t] of layer.tiles) {
      assert.deepEqual(copy.current.layer.tiles.get(k)?.oil, t.oil)
      assert.deepEqual(copy.current.layer.tiles.get(k)?.data, t.data)
    }
    doc.log[3].command.oilLoad[0] = -1
    assert.throws(() => validate(doc), /Invalid brush/)
    sheet.rinse()
    const before = mass()
    stroke(12, 112, 96)
    assert.equal(sheet.oilLoad, undefined)
    assert.equal(mass(), before)
    sheet.act({ kind: 'setOil' })
    stroke(15, 40, 42)
    assert.equal(sheet.oilLoad, undefined)
    assert.equal(mass(), before)
  }))

test('a new canvas runs gently downhill and replay preserves a saved level canvas', () =>
  withSheet(async sheet => {
    assert.deepEqual(sheet.tilt, { x: 0, y: 10 / 90 })
    const force = Math.sin(Math.PI / 18)
    assert.ok(Math.abs(sheet.downhill.y - force) < 1e-9)
    for (let i = 0; i < 2; i++) {
      sheet.act({ kind: 'stroke', tool: 'paint', brush: defaultBrush, seed: 123 + i })
      sheet.draw({ x: 34, y: 42, pressure: 0.86 })
      sheet.draw({ x: 94, y: 42, pressure: 0.86 })
      sheet.finish()
    }
    const last = sheet.log.at(-1)!
    assert.ok(last.command.kind === 'stroke' && last.command.residue)
    for (let i = 0; i < 32; i++) sheet.advance(Infinity)
    assert.ok(sheet.current.layer.runs.some(r => r.y > r.originY + 4))
    assert.ok(Math.abs(last.events.at(-1)![2] - force) < 1e-9)
    sheet.tilt = { x: 0, y: 0 }
    const restored = await restore(structuredClone(sheet.project))
    assert.deepEqual(restored.tilt, sheet.tilt)
    assert.deepEqual(restored.current.layer.runs, sheet.current.layer.runs)
  }))

test('timelapse counts pen samples, bundled water ticks and edits against the same timeline', () =>
  withSheet(sheet => {
    const { log } = structuredClone(snapshot)
    log[0].events.push([34, 42, 1, 170, 15, 27], [35, 42, 1, 140], [3, 0, 0, 50, 50, 50, 50, 50])
    log.push({ command: { kind: 'dry' }, layer: 1, events: [] })
    const delays = [...playback(sheet, log)]
    assert.deepEqual(delays, [0, ...Array(16).fill(8), 60, 0, 8, 8, 8, 110, 110])
    assert.equal(replayWork(log), delays.length)
    assert.equal(replayWork(log, [[7, 0, 0]]), delays.length + 7)
    assert.equal(timelapseLength(log), delays.reduce((sum, delay) => sum + delay, 0))
  }))

test('a long video gets a warning at the chosen speed and prefers H.264 where it can be made', () => {
  const hour = 3_600_000
  assert.equal(longVideo(60_000, 4), undefined)
  assert.equal(longVideo(hour / 10, 4), undefined)
  assert.match(longVideo(hour, 4)!, /At 4×.*15 minutes.*900 MB.*faster speed/)
  assert.match(longVideo(4 * hour, 16)!, /15 minutes.*MB\.$/)
  const all = () => true
  assert.match(videoTypes(1800, 1200, all)[0], /^video\/mp4;codecs=avc1/)
  assert.deepEqual(videoTypes(1800, 1200, type => type === 'video/webm'), ['video/webm', ''])
  assert.deepEqual(videoTypes(1801, 1200, all), ['video/webm', ''])
  assert.deepEqual(videoTypes(1800, 1200, all, false), ['video/webm', ''])
  assert.deepEqual(videoTypes(1800, 1200, () => false), [''])
})

test('canceling the first finger of a pinch preserves Redo and the saved log', () =>
  withSheet(sheet => {
    const cmd = snapshot.log[0].command
    sheet.act(cmd)
    sheet.draw({ x: 50, y: 42, pressure: 1 })
    sheet.finish()
    const log = sheet.log.slice()
    sheet.undo()
    sheet.act(cmd, true)
    sheet.draw({ x: 16, y: 16, pressure: 1 })
    assert.equal(sheet.project.log.length, 0)
    sheet.cancelTouch()
    assert.equal(sheet.current.layer.tiles.size, 0)
    assert.equal(sheet.future.length, 1)
    sheet.redo()
    assert.deepEqual(sheet.log, log)
    assert.ok(sheet.current.layer.tiles.size)
  }))

test('a paused project stays wet at rest and an old project uses normal time', () =>
  withSheet(async sheet => {
    sheet.speed = 0
    sheet.act(snapshot.log[0].command)
    sheet.draw({ x: 64, y: 64, pressure: 1 })
    sheet.finish()
    const reopened = await restore(structuredClone(sheet.project))
    assert.equal(reopened.speed, 0)
    assert.ok(reopened.wet)
    assert.deepEqual(reopened.log, sheet.log)
    sheet.speed = 1
    sheet.act({ kind: 'dry' })
    sheet.undo()
    assert.equal(sheet.project.speed, 0)
    assert.equal((await restore(structuredClone(snapshot))).speed, 1)
  }))

test('paint pickup restores pigment and local finish across relighting and replay', () =>
  withSheet(async sheet => {
    const p = { x: 52, y: 55, pressure: 1 }
    const brush = { ...defaultBrush, medium: 'oil' as const, metallic: true,
      color: '#deb153', flakes: 82, polish: 24 }
    sheet.act({ kind: 'stroke', tool: 'paint', brush, seed: 42 })
    sheet.draw(p)
    sheet.finish()
    const picked = { color: '#deb153', metallic: true, flakes: 82, polish: 24, medium: 'oil' }
    assert.deepEqual(sheet.material(p), picked)
    sheet.setLight({ ...defaultLight, x: 0.54 })
    assert.deepEqual((await restore(structuredClone(sheet.project))).material(p), picked)
  }))

test('a lost wash device preserves undo, provisional touches and the pen path', () =>
  withSheet(async sheet => {
    const mark = (touch = false) => {
      sheet.act(snapshot.log[0].command, touch)
      sheet.draw({ x: 34, y: 42, pressure: 1 })
    }
    mark()
    sheet.finish()
    sheet.advance(Infinity)
    const first = structuredClone(sheet.log)
    mark(true)
    await sheet.recoverWash()
    sheet.cancelTouch()
    assert.deepEqual(sheet.log, first)
    mark()
    await sheet.recoverWash()
    sheet.draw({ x: 60, y: 50, pressure: 1 })
    sheet.finish()
    assert.equal(sheet.log[1].events.length, 2)
    await sheet.undo()
    assert.deepEqual(sheet.log, first)
    const abort = new AbortController()
    abort.abort()
    await assert.rejects(async () => sheet.undo(undefined, { signal: abort.signal }), { name: 'AbortError' })
    assert.deepEqual(sheet.log, first)
    await sheet.undo()
    assert.equal(sheet.current.layer.tiles.size, 0)
    await sheet.redo()
    await sheet.redo()
    assert.equal(sheet.count, 2)
  }))

test('material eviction keeps older undo, redo, layers and a new branch usable', () =>
  withSheet(async sheet => {
    const stroke = (x: number) => {
      sheet.act(snapshot.log[0].command)
      sheet.draw({ x, y: 50, pressure: 1 })
      sheet.finish()
    }
    stroke(15)
    sheet.advance(Infinity)
    const film = sheet.current.layer.tiles.get(0)!.data.slice()
    sheet.act({ kind: 'add' })
    sheet.act({ kind: 'paper', paper: 'rough' })
    // Model memory pressure without allocating a large canvas in a unit test.
    sheet.history.at(-1)!.bytes = 90 * 1024 * 1024
    stroke(42)
    stroke(87)
    const log = structuredClone(sheet.log)
    assert.equal(sheet.history.length, 5)
    assert.equal(sheet.history[2].replay, true)
    await sheet.undo()
    await sheet.undo()
    await sheet.undo()
    assert.equal(sheet.paper, 'cold')
    assert.equal(sheet.selection, 2)
    await sheet.undo()
    assert.equal(sheet.sheets.length, 1)
    assert.deepEqual(sheet.current.layer.tiles.get(0)!.data, film)
    await sheet.undo()
    assert.equal(sheet.count, 0)
    assert.equal(sheet.current.layer.tiles.size, 0)
    for (let i = 0; i < 5; i++) await sheet.redo()
    assert.deepEqual(sheet.log, log)
    assert.equal(sheet.selection, 2)
    assert.equal(sheet.paper, 'rough')
    assert.ok(sheet.current.layer.tiles.size)
    await sheet.undo()
    stroke(61)
    assert.equal(sheet.future.length, 0)
    assert.notDeepEqual(sheet.log, log)
    await sheet.undo()
    await sheet.undo()
    assert.equal(sheet.current.layer.tiles.size, 0)
  }))

test('session undo keeps 48 actions, including edits evicted from the cache', () =>
  withSheet(async sheet => {
    for (let i = 1; i <= 52; i++) {
      sheet.act({ kind: 'change', changes: { opacity: i } })
      sheet.history.at(-1)!.bytes = 32 * 1024 * 1024
    }
    assert.equal(sheet.history.length, 48)
    for (let i = 0; i < 48; i++) await sheet.undo()
    assert.equal(sheet.current.opacity, 4)
    assert.equal(sheet.future.length, 48)
    for (let i = 0; i < 48; i++) await sheet.redo()
    assert.equal(sheet.current.opacity, 52)
  }))

// A digest of every tile plane on every sheet, in key order.
function paint(s: Studio) {
  const h = createHash('sha256')
  for (const { layer } of s.sheets) {
    h.update('|')
    for (const key of [...layer.tiles.keys()].sort((a, b) => a - b)) {
      const { data } = layer.tiles.get(key)!
      h.update(`${key}:`).update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    }
  }
  return h.digest('hex')
}
const saved = (s: Studio): Project => JSON.parse(JSON.stringify(s.project))

test('one Undo replay rebuilds the next five edits without changing the film or brush', () =>
  withSheet(async sheet => {
    function mark(seed: number) {
      sheet.act({ kind: 'stroke', tool: 'paint', brush: defaultBrush, seed })
      sheet.draw({ x: seed * 11, y: 65, pressure: .85 })
      sheet.draw({ x: seed * 11 + 27, y: 44, pressure: 1 })
      sheet.finish()
      sheet.advance(Infinity)
    }
    mark(1)
    mark(2)
    sheet.act({ kind: 'add' })
    sheet.rinse()
    mark(4)
    sheet.act({ kind: 'paper', paper: 'rough' })
    sheet.selection = 1
    mark(6)
    sheet.act({ kind: 'clear' })
    const original = saved(sheet)
    const s = await restore(structuredClone(original))
    let replays = 0
    for (let i = 0; i < 6; i++) {
      const target = s.history.at(-1)!
      const expected = await restore({
        ...original, log: original.log.slice(0, -1 - i), selection: target.entry.layer,
        rinsed: target.entry.rinsedBefore,
      })
      await s.undo(undefined, { accelerate: async () => { replays++; return false } })
      assert.equal(replays, 1)
      assert.equal(s.selection, expected.selection)
      assert.equal(s.paper, expected.paper)
      assert.deepEqual(s.residue, expected.residue)
      assert.equal(s.rinsed, expected.rinsed)
      assert.equal(s.sheets.length, expected.sheets.length)
      for (const [j, { layer }] of s.sheets.entries()) {
        const ref = expected.sheets[j].layer
        assert.equal(layer.phase, ref.phase)
        assert.deepEqual(layer.active, ref.active)
        assert.deepEqual(layer.runs, ref.runs)
        assert.equal(layer.tiles.size, ref.tiles.size)
        for (const [key, tile] of layer.tiles)
          for (const field of ['data', 'traps', 'damp', 'wind'] as const)
            assert.deepEqual(tile[field], ref.tiles.get(key)?.[field])
      }
    }
    assert.ok(s.history.at(-1)?.replay)
    for (let i = 0; i < 6; i++) await s.redo()
    assert.deepEqual(saved(s), original)
    assert.equal(paint(s), paint(sheet))
  }))

test('Undo before the pen lifts takes back the whole mark, ignores the rest of the drag and can redo it', () =>
  withSheet(async () => {
    const cmd = snapshot.log[0].command
    // On a new sheet, after Add layer and after a finished stroke.
    for (const earlier of [[], [{ kind: 'add' }], [{ ...cmd, seed: 7 }]] as Command[][]) {
      const sheet = new Studio(snapshot.spec)
      for (const c of earlier) {
        sheet.act(c)
        sheet.draw({ x: 20, y: 20, pressure: 1 })
        sheet.draw({ x: 30, y: 20, pressure: 1 })
        sheet.finish()
      }
      const log = structuredClone(sheet.log),
        before = paint(sheet)
      sheet.act(cmd)
      sheet.draw({ x: 40, y: 40, pressure: 1 })
      await sheet.undo()
      assert.ok(!sheet.activeStroke)
      sheet.draw({ x: 60, y: 60, pressure: 1 })
      sheet.draw({ x: 80, y: 80, pressure: 1 })
      sheet.finish()
      assert.deepEqual(sheet.log, log)
      assert.deepEqual([sheet.history.length, sheet.future.length], [log.length, 1])
      assert.equal(paint(sheet), before)
      validate(saved(sheet))
      await sheet.redo()
      assert.deepEqual(sheet.log.at(-1)!.events.map(e => e.slice(0, 3)), [[40, 40, 1]])
      assert.notEqual(paint(sheet), before)
      assert.equal(paint(sheet), paint(await restore(saved(sheet))))
    }
  }))

test('Clear before the pen lifts keeps the mark drawn so far in the log and ignores the rest of the drag', () =>
  withSheet(async sheet => {
    sheet.act(snapshot.log[0].command)
    sheet.draw({ x: 40, y: 40, pressure: 1 })
    sheet.act({ kind: 'clear' })
    sheet.draw({ x: 60, y: 60, pressure: 1 })
    sheet.finish()
    const doc = saved(sheet)
    validate(doc)
    assert.deepEqual(doc.log.map(e => [e.command.kind, e.events.length]), [['stroke', 1], ['clear', 0]])
    assert.equal(sheet.current.layer.tiles.size, 0)
    await sheet.undo()
    assert.ok(sheet.current.layer.tiles.size)
    assert.equal(paint(sheet), paint(await restore(saved(sheet))))
  }))

test('Redo before a touch lifts keeps the mark, which ends the redo branch like any new edit', () =>
  withSheet(async sheet => {
    const cmd = snapshot.log[0].command
    sheet.act(cmd)
    sheet.draw({ x: 50, y: 42, pressure: 1 })
    sheet.finish()
    await sheet.undo()
    sheet.act(cmd, true)
    sheet.draw({ x: 16, y: 16, pressure: 1 })
    await sheet.redo()
    assert.ok(!sheet.activeStroke)
    sheet.draw({ x: 30, y: 30, pressure: 1 })
    assert.equal(sheet.future.length, 0)
    const doc = saved(sheet)
    validate(doc)
    assert.deepEqual(doc.log.map(e => e.events.map(s => s.slice(0, 3))), [[[16, 16, 1]]])
  }))

test('a finished stroke still undoes and redoes to the same paint and log', () =>
  withSheet(async sheet => {
    sheet.act(snapshot.log[0].command)
    sheet.draw({ x: 40, y: 40, pressure: 1 })
    sheet.draw({ x: 90, y: 70, pressure: 0.6 })
    sheet.finish()
    const log = structuredClone(sheet.log),
      before = paint(sheet)
    await sheet.undo()
    assert.equal(sheet.current.layer.tiles.size, 0)
    assert.deepEqual([sheet.log.length, sheet.history.length, sheet.future.length], [0, 0, 1])
    await sheet.redo()
    assert.deepEqual([sheet.log.length, sheet.history.length, sheet.future.length], [1, 1, 0])
    assert.deepEqual(sheet.log, log)
    assert.equal(paint(sheet), before)
    assert.equal(paint(await restore(saved(sheet))), before)
  }))
