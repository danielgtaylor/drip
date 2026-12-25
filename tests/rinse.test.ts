import test from 'node:test'
import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { cache, discardCache, resume } from '../src/cache.ts'
import { serializeProject } from '../src/recovery.ts'
import { defaultBrush, type Brush } from '../src/materials.ts'
import { Studio, rebuild, restore, validate, type Project } from '../src/studio.ts'

async function withSheet(run: (sheet: Studio) => Promise<void>) {
  const keys = ['document', 'ImageData'] as const
  const original = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k))
  const ctx = { createPattern() {}, fillRect() {}, putImageData() {} }
  try {
    Object.assign(globalThis, {
      document: { createElement: () => ({ getContext: () => ctx }) },
      ImageData: class {},
    })
    await run(new Studio({ name: 'Rinse', sample: false, width: 128, height: 128, paper: 'cold' }))
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) Object.defineProperty(globalThis, k, original[i]!)
      else Reflect.deleteProperty(globalThis, k)
    })
  }
}

const saved = (s: Studio): Project => JSON.parse(JSON.stringify(s.project))
function mark(s: Studio, y: number, color: string, touch = false, brush: Partial<Brush> = {}) {
  s.act({ kind: 'stroke', tool: 'paint', brush: { ...defaultBrush, ...brush, color }, seed: 31 + y }, touch)
  s.draw({ x: 20, y, pressure: 1 }, 0)
  s.draw({ x: 100, y, pressure: 1 }, 16)
}
// What the next dirty stroke of the default brush would carry.
const carried = (s: Studio) => s.carryColor(defaultBrush)

test('a medium switch sets pigment aside until the next mark or rinse', () =>
  withSheet(async sheet => {
    const oil = { ...defaultBrush, medium: 'oil', shape: 'knife' } as const
    mark(sheet, 32, '#2855b9')
    sheet.finish()
    const wash = carried(sheet)
    assert.ok(wash)
    assert.equal(sheet.carryColor(oil), undefined)
    assert.equal(carried(sheet), wash)
    mark(sheet, 90, '#e59a28', false, { ...oil, metallic: true })
    sheet.finish()
    assert.equal(carried(sheet), undefined)
    assert.ok(sheet.carryColor(oil))
    sheet.rinse()
    assert.equal(sheet.carryColor(oil), undefined)
  }))

test('toggling a different layer never redirects the next stroke, including after replay', () =>
  withSheet(async sheet => {
    sheet.act({ kind: 'add' })
    sheet.act({ kind: 'change', target: 1, changes: { visible: false } })
    assert.equal(sheet.selection, 2)
    assert.equal(sheet.sheets[0].visible, false)
    assert.equal(sheet.current.visible, true)
    await sheet.undo()
    assert.equal(sheet.sheets[0].visible, true)
    assert.equal(sheet.selection, 2)
    await sheet.redo()
    mark(sheet, 50, '#2855b9')
    sheet.finish()
    const project = saved(sheet)
    const copy = await restore(project)
    assert.equal(copy.selection, 2)
    assert.equal(copy.sheets[0].visible, false)
    assert.equal(copy.sheets[0].layer.tiles.size, 0)
    assert.ok(copy.current.layer.tiles.size)
    await copy.undo()
    await copy.undo()
    assert.equal(copy.selection, 2)
    assert.equal(copy.sheets[0].visible, true)
    await copy.redo()
    assert.equal(copy.selection, 2)
    assert.equal(copy.sheets[0].visible, false)
    project.log[1].command = { kind: 'change', target: 99, changes: { visible: true } }
    assert.throws(() => validate(project), /Missing layer/)
  }))

test('layer order, opacity and the loaded tip survive a mixed-media project copy', () =>
  withSheet(async sheet => {
    mark(sheet, 35, '#2855b9')
    sheet.finish()
    sheet.act({ kind: 'add' })
    const oil = { ...defaultBrush, medium: 'oil', shape: 'flat', metallic: true } as const
    mark(sheet, 65, '#c98f24', false, oil)
    sheet.finish()
    const load = sheet.carryColor(oil)
    assert.ok(load?.[3])
    sheet.act({ kind: 'change', changes: { opacity: 61 } })
    sheet.act({ kind: 'lower' })
    const project = saved(sheet)
    validate(project)
    const copy = await restore(project)
    assert.deepEqual(copy.sheets.map(s => [s.id, s.opacity]), [[2, 61], [1, 100]])
    assert.equal(copy.selection, 2)
    assert.deepEqual(copy.carryColor(oil), load)
    await copy.undo()
    assert.deepEqual(copy.sheets.map(s => s.id), [1, 2])
    assert.equal(copy.selection, 2)
    await copy.undo()
    assert.equal(copy.current.opacity, 100)
    await copy.redo()
    await copy.redo()
    assert.deepEqual(copy.sheets.map(s => [s.id, s.opacity]), [[2, 61], [1, 100]])
    assert.deepEqual(copy.carryColor(oil), load)
  }))

test('reopening from cached pixels seeds lazy Undo, preserving the brush, layer changes and paused wash', () =>
  withSheet(async sheet => {
    mark(sheet, 35, '#2855b9')
    sheet.finish()
    sheet.advance(Infinity)
    const stain = sheet.residue
    const before = sheet.current.layer.tiles.get(0)!.data.slice()
    sheet.act({ kind: 'add' })
    sheet.rinse()
    mark(sheet, 90, '#d03a20')
    sheet.finish()
    sheet.act({ kind: 'delete' })
    const doc = saved(sheet)
    await cache(sheet, serializeProject(sheet.project), 31)
    const hit = await resume(doc, 31)
    assert.ok(hit && !hit.tail.entries.length)
    const s = await rebuild(hit.studio, doc, hit.tail, {})
    assert.equal(s.history.length, 4)
    assert.ok(s.history.every(cp => cp.replay && !cp.bytes && !cp.changes.size && !cp.sheets.length))
    const stop = new AbortController()
    stop.abort()
    await assert.rejects(s.undo(undefined, { signal: stop.signal })!, { name: 'AbortError' })
    assert.deepEqual(saved(s), doc)
    await s.undo()
    assert.equal(s.selection, 2)
    assert.ok(s.current.layer.tiles.size)
    await s.undo()
    assert.equal(s.rinsed, true)
    assert.equal(s.residue, undefined)
    await s.undo()
    assert.equal(s.sheets.length, 1)
    assert.deepEqual(s.residue, stain)
    assert.deepEqual(s.current.layer.tiles.get(0)!.data, before)
    assert.equal(s.project.speed, 0)
    await s.redo()
    await s.redo()
    await s.redo()
    assert.deepEqual(saved(s), doc)
    await s.undo()
    mark(s, 40, '#2855b9')
    s.finish()
    assert.equal(s.future.length, 0)
  }))

test('on-demand Undo recovers a pickup-only oil brush from the earlier paint instead of the final rinse', () =>
  withSheet(async sheet => {
    const oil = { medium: 'oil', shape: 'flat', size: 32 } as const
    mark(sheet, 40, '#d03a20', false, oil)
    sheet.finish()
    mark(sheet, 40, '#2855b9', false, { ...oil, load: 0, pickupOnly: true })
    sheet.finish()
    const load = saved(sheet).oilLoad
    assert.ok(load)
    sheet.act({ kind: 'add' })
    sheet.rinse()
    const doc = saved(sheet)
    const reopened = await restore(structuredClone(doc))
    await reopened.undo()
    assert.deepEqual(saved(reopened).oilLoad, load)
    assert.equal(reopened.rinsed, false)
    await reopened.redo()
    assert.deepEqual(saved(reopened), doc)
  }))

test('shared files expose up to 48 edits and edited examples retain their original strokes', () =>
  withSheet(async sheet => {
    for (let i = 0; i < 54; i++) sheet.act({ kind: 'change', changes: { opacity: i } })
    const doc = saved(sheet)
    const imported = await restore(doc)
    assert.equal(imported.history.length, 48)
    await imported.undo()
    assert.equal(imported.current.opacity, 52)
    for (let i = 1; i < 48; i++) await imported.undo()
    assert.equal(imported.current.opacity, 5)
    assert.equal(imported.history.length, 0)
    for (let i = 0; i < 48; i++) await imported.redo()
    assert.deepEqual(saved(imported), doc)
    const example = await restore({ ...structuredClone(doc), undoStart: doc.log.length })
    assert.equal(example.history.length, 0)
    example.act({ kind: 'clear' })
    const again = await restore(saved(example))
    assert.equal(again.history.length, 1)
    await again.undo()
    await again.undo()
    assert.deepEqual(again.log, doc.log)
    assert.throws(() => validate({ ...doc, undoStart: doc.log.length + 1 }))
  }))

test('a rinsed brush stays clean after saving and reopening, by replay and from the tile cache', () =>
  withSheet(async sheet => {
    mark(sheet, 40, '#d03a20')
    sheet.finish()
    const stain = sheet.residue
    assert.ok(stain)
    // The tile snapshot is taken while the brush is still loaded.
    assert.equal(await cache(sheet, serializeProject(sheet.project), 1), true)
    sheet.rinse()
    assert.equal(await cache(sheet, serializeProject({ ...sheet.project, rinsed: undefined }), 1), undefined)
    const doc = saved(sheet)
    validate(doc)
    const copy = await restore(structuredClone(doc))
    assert.equal(copy.residue, undefined)
    assert.equal(carried(copy), undefined)
    assert.equal(doc.rinsed, true)
    assert.deepEqual(saved(copy), doc)
    const again = await restore(saved(copy))
    assert.equal(again.residue, undefined)
    assert.deepEqual(saved(again), doc)

    const cached = await resume(structuredClone(doc), 1)
    assert.ok(cached)
    assert.deepEqual(cached.studio.residue, stain)
    const resumed = await rebuild(cached.studio, doc, cached.tail, {})
    assert.equal(resumed.residue, undefined)
    assert.equal(carried(resumed), undefined)
    assert.deepEqual(saved(resumed), doc)

    // A snapshot taken while rinsed, then a new mark: the tail reloads the brush.
    assert.equal(await cache(sheet, serializeProject(sheet.project), 1), true)
    mark(sheet, 90, '#2855b9')
    sheet.finish()
    const next = saved(sheet)
    assert.equal(next.rinsed, undefined)
    const tail = await resume(structuredClone(next), 1)
    assert.ok(tail && tail.tail.entries.length === 1)
    const reloaded = await rebuild(tail.studio, next, tail.tail, {})
    assert.deepEqual(reloaded.residue, sheet.residue)
    assert.deepEqual(saved(reloaded), next)
  }))

test('a moving GPU wash cannot publish old pixels under a newer log', () =>
  withSheet(async sheet => {
    mark(sheet, 35, '#227799')
    sheet.finish()
    await cache(sheet, serializeProject(sheet.project), 11)
    mark(sheet, 79, '#5533bb')
    sheet.finish()
    sheet.live = { unsynced: true } as Studio['live']
    assert.equal(await cache(sheet, serializeProject(sheet.project), 11), undefined)
    sheet.live = undefined
    const cached = await resume(saved(sheet), 11)
    assert.equal(cached?.tail.entries.length, 1)
    assert.equal(await cache(sheet, serializeProject(sheet.project), 11), true)
    assert.equal((await resume(saved(sheet), 11))?.tail.entries.length, 0)
  }))

test('two small snapshots survive switching, with eviction, deletion and a space limit', () =>
  withSheet(async sheet => {
    mark(sheet, 40, '#d03a20')
    sheet.finish()
    const a = saved(sheet)
    await cache(sheet, serializeProject(sheet.project), 1)
    mark(sheet, 90, '#2855b9')
    sheet.finish()
    const b = saved(sheet)
    await cache(sheet, serializeProject(sheet.project), 2)
    assert.equal((await resume(a, 1))?.refresh, false)
    assert.equal((await resume(b, 2))?.refresh, false)
    assert.equal(await resume(a, 2), undefined)
    await cache(sheet, serializeProject(sheet.project), 3)
    assert.equal(await resume(a, 1), undefined)
    assert.ok(await resume(b, 2))
    await discardCache(2)
    assert.equal(await resume(b, 2), undefined)
    assert.ok(await resume(b, 3))
    // Exercise the byte limit without allocating a large canvas.
    Object.defineProperty(sheet.current.layer.tiles.get(0)!, 'bytes', { value: 128 * 1024 * 1024 })
    await cache(sheet, serializeProject(sheet.project), 4)
    assert.equal(await resume(b, 3), undefined)
    assert.ok(await resume(b, 4))
    await discardCache()
    assert.equal(await resume(b, 4), undefined)
  }))

test('painting after a rinse clears the saved flag, and undo and redo keep it with the brush', () =>
  withSheet(async sheet => {
    // Reopening the saved project must give the brush the live studio has.
    const agrees = async () => {
      const copy = await restore(saved(sheet))
      assert.deepEqual(copy.residue, sheet.residue)
      assert.equal(copy.rinsed, sheet.rinsed)
    }
    mark(sheet, 30, '#d03a20')
    sheet.finish()
    sheet.rinse()
    await agrees()
    assert.equal(saved(sheet).rinsed, true)
    // While a mark is in the saved log, replay loads the brush from it.
    mark(sheet, 60, '#2855b9')
    assert.equal(saved(sheet).rinsed, undefined)
    sheet.finish()
    assert.ok(sheet.residue)
    assert.equal(saved(sheet).rinsed, undefined)
    await agrees()
    await sheet.undo()
    assert.equal(sheet.residue, undefined)
    assert.equal(saved(sheet).rinsed, true)
    await agrees()
    await sheet.redo()
    assert.ok(sheet.residue)
    assert.equal(saved(sheet).rinsed, undefined)
    await agrees()
    await sheet.undo()
    await sheet.undo()
    assert.equal(saved(sheet).log.length, 0)
    assert.equal(saved(sheet).rinsed, undefined)
    await sheet.redo()
    assert.equal(sheet.residue, undefined)
    assert.equal(saved(sheet).rinsed, true)
    await agrees()
    // The same through undo entries that are rebuilt from the log.
    await sheet.redo()
    for (const cp of sheet.history) (sheet as unknown as { release(c: unknown): void }).release(cp)
    await sheet.undo()
    assert.equal(sheet.residue, undefined)
    assert.equal(saved(sheet).rinsed, true)
    await agrees()
  }))

test('a cancelled touch keeps the rinse, and a project that was never rinsed saves as before', () =>
  withSheet(async sheet => {
    const fields = ['version', 'oilLoad', 'spec', 'log', 'speed', 'light', 'water', 'tilt', 'selection']
    assert.deepEqual(Object.keys(sheet.project), fields)
    mark(sheet, 30, '#d03a20')
    sheet.finish()
    assert.deepEqual(Object.keys(sheet.project), fields)
    assert.equal(JSON.stringify(sheet.project).includes('rinsed'), false)
    sheet.rinse()
    mark(sheet, 60, '#2855b9', true)
    assert.equal(saved(sheet).rinsed, true)
    sheet.cancelTouch()
    assert.equal(sheet.residue, undefined)
    assert.equal(saved(sheet).rinsed, true)
    assert.equal(saved(sheet).log.length, 1)
  }))

test('validate accepts a missing or boolean rinse flag and rejects anything else', () => {
  const doc: Project = {
    version: 1,
    spec: { name: 'Rinse', sample: false, width: 64, height: 64, paper: 'cold' },
    log: [],
    light: { x: 0.3, y: -0.4, reflection: 50, shadow: 50 },
    tilt: { x: 0, y: 0 },
    selection: 1,
  }
  for (const rinsed of [undefined, true, false]) validate({ ...doc, rinsed } as Project)
  for (const rinsed of ['yes', 1, 0, null, {}])
    assert.throws(() => validate({ ...doc, rinsed } as unknown as Project), /Invalid painting/)
})
