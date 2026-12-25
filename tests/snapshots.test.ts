import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import 'fake-indexeddb/auto'
import { cache, cachePassing, discardCache, resume, thin } from '../src/cache.ts'
import { serializeProject, type SavedStates } from '../src/recovery.ts'
import { defaultBrush, type Brush, type PaintTool } from '../src/materials.ts'
import { Studio, rebuild, replayWork, restore, type Command, type Project } from '../src/studio.ts'

async function withSheet(run: (sheet: Studio) => Promise<void>) {
  const keys = ['document', 'ImageData'] as const
  const original = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k))
  const ctx = { createPattern() {}, fillRect() {}, putImageData() {} }
  try {
    Object.assign(globalThis, {
      document: { createElement: () => ({ getContext: () => ctx }) },
      ImageData: class {},
    })
    await run(new Studio({ name: 'Snapshots', sample: false, width: 128, height: 128, paper: 'cold' }))
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) Object.defineProperty(globalThis, k, original[i]!)
      else Reflect.deleteProperty(globalThis, k)
    })
    await discardCache()
  }
}

const saved = (s: Studio): Project => JSON.parse(JSON.stringify(s.project))
const save = (s: Studio) => cache(s, serializeProject(s.project), 1)
const states: SavedStates = {
  nearest: (project, keepUndo) => resume(project, 1, undefined, keepUndo),
  save: (studio, project, clock) => cachePassing(studio, project, 1, clock),
}
// Every plane of every sheet, the drips and the layer list.
function paint(s: Studio) {
  const h = createHash('sha256')
  for (const { id, visible, opacity, layer } of s.sheets) {
    h.update(JSON.stringify([id, visible, opacity, layer.phase, [...layer.active].sort(), layer.runs]))
    for (const key of [...layer.tiles.keys()].sort((a, b) => a - b)) {
      const tile = layer.tiles.get(key)!
      for (const field of ['data', 'damp', 'traps', 'wind', 'oil', 'ground', 'stain', 'intercoat', 'body'] as const) {
        const plane = tile[field]
        h.update(key + field)
        if (plane) h.update(new Uint8Array(plane.buffer, plane.byteOffset, plane.byteLength))
      }
    }
  }
  return h.digest('hex')
}
function stroke(s: Studio, tool: PaintTool, brush: Partial<Brush>, y: number, steps: number) {
  s.act({ kind: 'stroke', tool, seed: 40 + y, brush: { ...defaultBrush, size: 30, ...brush } })
  s.draw({ x: 20, y, pressure: 1 }, 0)
  s.draw({ x: 105, y: y + 9, pressure: .7 }, 16)
  s.finish()
  for (let i = 0; i < steps; i++) s.advance(Infinity)
}
async function store<T>(run: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>(ok => {
    const open = indexedDB.open('drip-resume-1')
    open.onsuccess = () => ok(open.result)
  })
  const tx = db.transaction('studio', 'readwrite'), all = run(tx.objectStore('studio'))
  await new Promise<void>(ok => { tx.oncomplete = () => ok() })
  db.close()
  return all.result
}
const names = async () => (await store(s => s.getAllKeys(IDBKeyRange.bound([1, 'a'], [1, 'z'])))).map(k => (k as [number, string])[1])
type Slots = { id: number; snapshots: { engine: number; generation: string; edits: number; tiles: Map<string, number> }[] }[]
const slots = () => store<Slots>(s => s.get('slots'))
// Mark everything that is stored as the work of an earlier engine.
async function age() {
  const all = await slots()
  for (const { snapshots } of all) for (const s of snapshots) s.engine = 1
  await store(s => s.put(all, 'slots'))
  for (const name of await names()) {
    if (!name.startsWith('manifest-')) continue
    const manifest = await store(s => s.get([1, name]))
    await store(s => s.put({ ...manifest, engine: 1 }, [1, name]))
  }
}
// Washes that keep flowing, and every other kind of edit in between.
const edits: ((s: Studio) => void)[] = [
  s => stroke(s, 'paint', { color: '#2855b9' }, 30, 150),
  s => { s.tilt = { x: .3, y: .5 }; stroke(s, 'paint', { color: '#d03a20' }, 60, 150) },
  s => stroke(s, 'paint', { medium: 'oil', shape: 'flat', color: '#e59a28' }, 80, 90),
  s => stroke(s, 'smudge', {}, 76, 60),
  s => stroke(s, 'erase', {}, 40, 60),
  s => { s.rinse(); s.act({ kind: 'add' }) },
  s => { s.tilt = { x: 0, y: 0 }; stroke(s, 'paint', { color: '#2f7a4d' }, 50, 180) },
  s => s.act({ kind: 'change', target: 1, changes: { opacity: 60 } }),
  s => stroke(s, 'blow', {}, 55, 90),
  s => stroke(s, 'lift', {}, 48, 40),
  s => s.act({ kind: 'dry' }),
  s => s.act({ kind: 'lower' }),
]

for (const cached of [true, false])
  test(`${cached ? 'after resuming' : 'after a full replay'}, a long Undo repeats only the last part and restores the same paint`, () =>
    withSheet(async sheet => {
      const seen = [paint(sheet)]
      for (let i = 0; i < 22; i++) {
        edits[i % 12 === 5 && i > 12 ? 0 : i % 12](sheet)
        seen.push(paint(sheet))
        if (cached) assert.equal(await save(sheet), true)
      }
      const doc = saved(sheet), hit = await resume(doc, 1)
      assert.equal(!!hit, cached)
      const s = hit ? await rebuild(hit.studio, doc, hit.tail, {}) : await restore(doc, { states })
      s.states = states
      const replays: number[] = []
      const accelerate = async (...args: unknown[]) => {
        replays.push(args[4] as number)
        return false
      }
      while (s.history.length) {
        await s.undo(undefined, { accelerate })
        assert.equal(paint(s), seen[s.log.length], `Edit ${s.log.length + 1} left a trace`)
      }
      const total = replayWork(doc.log)
      assert.ok(total > 1700 && Math.max(...replays) < total * .7, `Replayed ${replays} of ${total}`)
      while (s.future.length) await s.redo()
      assert.deepEqual(saved(s), doc)
      assert.equal(paint(s), seen.at(-1))
    }))

test('a rebuild ignores states from an undone branch or another engine', () =>
  withSheet(async sheet => {
    sheet.states = states
    for (let i = 0; i < 9; i++) {
      stroke(sheet, 'paint', { color: '#2855b9' }, 20 + 9 * i, 160)
      await save(sheet)
    }
    // Paint something else before the next save can replace the old branch.
    for (let i = 0; i < 4; i++) await sheet.undo()
    for (let i = 0; i < 4; i++) stroke(sheet, 'paint', { color: '#d03a20' }, 90 - 9 * i, 160)
    const doc = saved(sheet), tail = (await resume(doc, 1))!.tail
    assert.ok(tail.entries.length >= 4 && tail.entries.length < 9)
    const near = await restore(doc, { states })
    assert.equal(paint(near), paint(sheet))

    await age()
    assert.equal(await resume(doc, 1), undefined)
    assert.equal(paint(await restore(doc, { states })), paint(sheet))
  }))

for (const rebuilt of [true, false])
  test(`states of another engine make way when ${rebuilt ? 'a rebuild' : 'an autosave'} stores new ones`, () =>
    withSheet(async sheet => {
      for (let i = 0; i < 10; i++) {
        stroke(sheet, 'paint', { color: '#2855b9' }, 20 + 9 * i, 390)
        await save(sheet)
      }
      const doc = saved(sheet), seen = paint(sheet)
      await cache(sheet, serializeProject(sheet.project), 2)
      const kept = (await slots()).find(s => s.id === 1)!.snapshots.length
      await age()
      if (rebuilt) assert.equal(paint(await restore(doc, { states })), seen)
      else await save(sheet)

      const all = await slots(), { snapshots } = all.find(s => s.id === 1)!
      assert.deepEqual(all.map(s => s.id), [1], 'The other painting kept states that nothing can use')
      assert.ok(snapshots.every(s => s.engine !== 1), 'An old state is still there')
      if (rebuilt) assert.ok(snapshots.length >= kept - 1, `Only ${snapshots.length} of ${kept} states came back`)
      const used = snapshots.flatMap(s => ['manifest-' + s.generation, ...s.tiles.keys()])
      assert.deepEqual((await names()).sort(), [...new Set(used)].sort())
      const { tail } = (await resume(doc, 1))!
      assert.ok(replayWork(tail.entries, tail.extra) < replayWork(doc.log) / 3)
    }))

test('saved states share unchanged tiles and leave none behind', () =>
  withSheet(async sheet => {
    const command: Command = { kind: 'stroke', tool: 'paint', seed: 3, brush: { ...defaultBrush, size: 16 } }
    for (let i = 0; i < 8; i++) {
      // Only the first tile changes, and only the last corner stays dry.
      sheet.act(command)
      sheet.draw({ x: 20, y: 20, pressure: 1 }, 0)
      sheet.finish()
      if (!i) {
        sheet.act({ ...command, brush: { ...defaultBrush, size: 16, medium: 'oil' } })
        sheet.draw({ x: 100, y: 100, pressure: 1 }, 0)
        sheet.finish()
      }
      sheet.recordFlow(sheet.water, 0, 0)
      ;(sheet.log.at(-1)!.events.at(-1) as number[])[0] = 600
      await save(sheet)
    }
    const keys = await names()
    const count = (start: string) => keys.filter(k => k.startsWith(start)).length
    const states = count('manifest-')
    assert.ok(states > 3 && states < 8)
    assert.equal(count('t1-3-'), 1)
    assert.equal(count('t1-0-'), states)
  }))

test('older states get sparse, within reach of Undo and the space limit', () => {
  const run = (count: number, edits: number, bytes: number) => {
    let kept: ReturnType<typeof thin> = []
    for (let i = 1; i <= count; i++)
      kept = thin([...kept, { engine: 1, generation: String(i), edits: i * edits, work: i * 520, tiles: new Map([['t' + i, bytes]]) }])
    return kept
  }
  const long = run(200, 1, 1), end = 200 * 520
  assert.ok(long.length < 20)
  for (const [i, s] of long.entries()) {
    const gap = (long[i + 1]?.work ?? end) - s.work, age = end - s.work
    assert.ok(gap <= Math.max(1040, age * .75), `${gap} steps apart at an age of ${age}`)
  }
  // One state lies beyond the 48 edits of Undo, and only one.
  assert.equal(long.filter(s => s.edits < 200 - 48).length, 1)
  assert.equal(run(200, 60, 1).length, 2)
  const large = run(30, 1, 60 * 1024 * 1024)
  assert.ok(large.length > 1 && large.length <= 4)
  assert.equal(run(30, 1, 300 * 1024 * 1024).length, 1)
})
