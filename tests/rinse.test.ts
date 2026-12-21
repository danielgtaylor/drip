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
