import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultBrush, defaultLight } from '../src/materials.ts'
import { restore, validate, type Entry, type Project } from '../src/studio.ts'

const project = (log: unknown[], extra: Partial<Project> = {}): Project => ({
  version: 1,
  spec: { name: 'Check', sample: false, width: 128, height: 128, paper: 'cold' },
  log: log as Entry[],
  light: defaultLight,
  tilt: { x: 0, y: 0 },
  selection: 1,
  ...extra,
})
const command = (kind: string, layer?: number) => ({ command: { kind }, layer, events: [] })
const stroke = (seed: unknown) => ({
  command: { kind: 'stroke', tool: 'paint', brush: { ...defaultBrush, medium: 'oil', shape: 'flat', split: '#ffcc17' }, seed },
  layer: 1,
  events: [[20, 40, 1, 0], [100, 60, 1, 16]],
})

async function withCanvas(run: () => Promise<void>) {
  const keys = ['document', 'ImageData'] as const
  const original = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k))
  const ctx = { createPattern() {}, fillRect() {}, putImageData() {} }
  try {
    Object.assign(globalThis, { document: { createElement: () => ({ getContext: () => ctx }) }, ImageData: class {} })
    await run()
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) Object.defineProperty(globalThis, k, original[i]!)
      else Reflect.deleteProperty(globalThis, k)
    })
  }
}

test('validate follows the layers as replay will and rejects an entry or selection without one', () =>
  withCanvas(async () => {
    // Layers 1, 3, 2 after two adds, then 3 is deleted and 1 raised above 2.
    const log = [command('add', 1), command('add', 1), command('delete', 3), command('raise', 1), command('dry', 2)]
    validate(project(log, { selection: 1 }))
    const studio = await restore(project(log, { selection: 1 }))
    assert.deepEqual(studio.sheets.map(s => s.id), [2, 1])
    assert.throws(() => validate(project(log, { selection: 3 })), /Missing layer/)
    assert.throws(() => validate(project([...log, command('dry', 3)])), /Missing layer/)
    assert.throws(() => validate(project([command('dry')])), /Missing layer/)
    assert.throws(() => validate(project([command('dry', '1' as unknown as number)])), /Missing layer/)
    assert.throws(() => validate(project([], { selection: 99 })), /Missing layer/)
    // An add takes the highest live id plus one, even after the top layer
    // and others below it were deleted.
    const reused = [command('add', 1), command('add', 2), command('add', 3), command('delete', 2), command('delete', 4), command('add', 1)]
    validate(project([...reused, command('dry', 4)], { selection: 4 }))
    assert.deepEqual((await restore(project(reused, { selection: 4 }))).sheets.map(s => s.id), [1, 4, 3])
    assert.throws(() => validate(project([...reused, command('dry', 2)], { selection: 4 })), /Missing layer/)
    const emptied = [command('add', 1), command('add', 2), command('delete', 2), command('delete', 3), command('add', 1)]
    validate(project([...emptied, command('dry', 2)], { selection: 2 }))
    assert.deepEqual((await restore(project(emptied, { selection: 2 }))).sheets.map(s => s.id), [1, 2])
    assert.throws(() => validate(project([...emptied, command('dry', 3)], { selection: 2 })), /Missing layer/)
  }))

// A missing or text seed paints NaN. The app only writes integers, so null
// (which paints as 0) is refused too.
test('validate rejects a seed that is not a finite number', () => {
  for (const seed of [undefined, null, 'x', NaN, Infinity])
    assert.throws(() => validate(project([stroke(seed)])), /Invalid brush/, String(seed))
  for (const seed of [0, 2139066502, -5.5, 1e300]) validate(project([stroke(seed)]))
})

test('validate refuses more live layers than any browser could hold, before allocating one', () => {
  const big = { name: 'Big', sample: false, width: 3000, height: 2000, paper: 'cold' } as const
  const adds = (n: number) => Array.from({ length: n }, () => command('add', 1))
  validate(project(adds(356), { spec: big }))
  assert.throws(() => validate(project(adds(357), { spec: big })), /Too many layers/)
  assert.throws(() => validate(project(adds(20000), { spec: big })), /Too many layers/)
  // Deleted layers release their canvas.
  validate(project(adds(400).flatMap(e => [e, command('delete', 2)]), { spec: big }))
})
