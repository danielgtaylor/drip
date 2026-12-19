import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { examples } from '../src/examples.ts'
import { restore, validate } from '../src/studio.ts'

// The painting menu opens these from the main bundle. Vite inlines every
// project in examples/, so the folder and the list must agree.
const dir = new URL('../src/examples/', import.meta.url)
const files = readdirSync(dir).filter((f) => !f.startsWith('.'))

// Replay needs only the paper setup calls from the canvas, without a
// browser or a render pass. Put the globals back for the other tests.
async function withCanvas(run: () => Promise<void>) {
  const keys = ['document', 'ImageData'] as const
  const original = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k))
  const ctx = new Proxy({}, { get: (_t, k) => (k === 'canvas' ? {} : () => ({ data: new Uint8ClampedArray(4) })) })
  try {
    Object.assign(globalThis, {
      document: { createElement: () => ({ getContext: () => ctx, width: 0, height: 0 }) },
      ImageData: class {
        data: unknown
        constructor(d: unknown) {
          this.data = d
        }
      },
    })
    await run()
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) Object.defineProperty(globalThis, k, original[i]!)
      else Reflect.deleteProperty(globalThis, k)
    })
  }
}

test('the example list matches the bundled projects', () => {
  assert.deepEqual(examples.map((e) => e.file).sort(), [...files].sort())
  assert.equal(new Set(examples.map((e) => e.name)).size, examples.length)
  for (const e of examples) assert.ok(e.hint.trim(), e.file + ' needs a line on what to try')
})

test('the examples stay small enough to inline in the Mac document', () => {
  const total = files.reduce((n, f) => n + statSync(new URL(f, dir)).size, 0)
  assert.ok(total <= 256000, `examples total ${total} bytes`)
})

for (const e of examples)
  test(`example ${e.file} opens and replays`, () =>
    withCanvas(async () => {
      const project = JSON.parse(readFileSync(new URL(e.file, dir), 'utf8'))
      validate(project)
      assert.equal(project.spec.name, e.name)
      const studio = await restore(project)
      assert.equal(studio.log.length, project.log.length)
      // Paint can evolve across releases. The examples must still leave
      // usable marks when their strokes run through today's engine.
      assert.ok(studio.sheets.some(sheet => sheet.layer.tiles.size > 0))
      for (const { layer } of studio.sheets) {
        for (const tile of layer.tiles.values()) {
          for (const plane of [tile.data, tile.oil, tile.wind]) {
            if (plane) assert.ok(plane.every(Number.isFinite), 'Invalid paint in ' + e.file)
          }
        }
      }
    }))
