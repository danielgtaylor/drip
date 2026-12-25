import assert from 'node:assert/strict'
import test from 'node:test'
import { N, OIL, SIDE, STRIDE, W } from '../src/paint.ts'
import { SET } from '../src/oil.ts'
import { Studio } from '../src/studio.ts'

// Capture tile writes from the real CPU shader and inputs to a still export.
class Surface {
  tiles = new Map<number, Uint8ClampedArray>()
  writes = 0
  sources: Surface[] = []
  getContext() { return this }
  createPattern() {}
  fillRect() {}
  drawImage(source: Surface) { this.sources.push(source) }
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4) } }
  putImageData(img: ImageData, x: number) {
    this.writes++
    if (img.data) this.tiles.set(x, img.data.slice())
  }
  clearRect(x: number, _y: number, w: number) {
    if (w > SIDE) this.tiles.clear()
    else this.tiles.delete(x)
  }
}

// Average composited grayscale values over 2×2 and 3×3 footprints, close
// to the zoom used to fit a 6 × 4 painting on a laptop or tablet.
function checkContrast(pixels: Uint8ClampedArray) {
  for (const paper of [16, 245]) {
    for (const size of [2, 3]) {
      for (const top of [0, 16, 32]) {
        const samples: number[] = []
        for (let y = top; y <= top + 16 - size; y += size)
          for (let x = 0; x <= SIDE - size; x += size) {
            let value = 0
            for (let dy = 0; dy < size; dy++)
              for (let dx = 0; dx < size; dx++) {
                const j = ((y + dy) * SIDE + x + dx) * 4
                const ink = 0.2126 * pixels[j] + 0.7152 * pixels[j + 1] + 0.0722 * pixels[j + 2]
                value += paper + (ink - paper) * pixels[j + 3] / 255
              }
            samples.push(value / (size * size))
          }
        const darkest = Math.min(...samples), lightest = Math.max(...samples)
        assert.ok(darkest < 100 && lightest > 160 && lightest - darkest > 100,
          JSON.stringify({ paper, size, top, darkest, lightest }))
      }
    }
  }
}

test('wetness follows the active visible layer, separate from artwork and project', () => {
  const keys = ['document', 'ImageData'] as const
  const before = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k))
  try {
    Object.assign(globalThis, { document: { createElement: () => new Surface() }, ImageData: class {} })
    const s = new Studio({ name: 'Wetness', width: SIDE * 2, height: SIDE, sample: false, paper: 'cold' })
    const { layer, canvas } = s.current
    for (const key of [0, 1]) {
      const tile = layer.touch(key)
      tile.damp = new Float32Array(N)
      tile.body = new Uint16Array(N)
      tile.oil = new Float32Array(N * 4)
      layer.active.add(key)
      for (let i = 0; i < N; i++) {
        if (i < 16 * SIDE) tile.data[i * STRIDE + W] = 1
        else if (i < 32 * SIDE) tile.damp[i] = 1
        else if (i < 48 * SIDE) {
          tile.body[i] = SET
          tile.data[i * STRIDE + OIL] = 1
        }
      }
    }
    s.render()
    const art = structuredClone((canvas as unknown as Surface).tiles)
    const writes = (canvas as unknown as Surface).writes
    const project = JSON.stringify(s.project)
    s.showWater(true)
    s.render(0)
    assert.equal(s.dirty, true)
    assert.equal(layer.changed.size, 0)
    s.render()
    assert.equal(s.dirty, false)
    assert.equal((canvas as unknown as Surface).writes, writes)
    assert.equal(JSON.stringify(s.project), project)
    assert.deepEqual((canvas as unknown as Surface).tiles, art)
    const guide = s.wetnessSurface() as unknown as Surface
    assert.deepEqual((s.composite() as unknown as Surface).sources, [s.base, canvas])
    const pixels = guide.tiles.get(0)!
    assert.deepEqual(pixels, guide.tiles.get(SIDE))
    const alpha = (x: number, y: number) => pixels[(y * SIDE + x) * 4 + 3]
    // Distinct even without color. Rising stripes cross the tile seam.
    assert.equal(alpha(63, 1), alpha(0, 0))
    assert.ok(alpha(28, 4) > alpha(4, 4))
    assert.ok(alpha(8, 24) > alpha(12, 24))
    assert.ok(alpha(4, 36) > alpha(12, 36))
    assert.equal(alpha(8, 56), 0)
    checkContrast(pixels)

    // Repainting a changed tile must produce the same guide as switching
    // on wetness for an already shaded tile.
    const guideWrites = guide.writes
    layer.invalidate(0)
    s.render()
    assert.equal(guide.writes, guideWrites + 1)
    assert.deepEqual(guide.tiles.get(0), pixels)

    s.act({ kind: 'add' })
    assert.equal(s.wetnessSurface(), guide)
    assert.equal(guide.tiles.size, 0) // even before the next frame
    s.render()
    assert.equal(guide.tiles.size, 0)
    s.selection = 1
    s.render()
    assert.deepEqual(guide.tiles.get(0), pixels)
    for (const changes of [{ visible: false }, { visible: true, opacity: 0 }]) {
      s.act({ kind: 'change', changes })
      assert.equal(s.wetnessSurface(), undefined)
      s.render()
      assert.equal(s.dirty, false)
    }
    s.act({ kind: 'change', changes: { opacity: 1 } })
    assert.equal(s.wetnessSurface(), guide)
    s.render()
    assert.deepEqual(guide.tiles.get(0), pixels)

    // A resident GPU page supplies its own guide. Rebuild the CPU map
    // after handoff even if the same layer stays selected.
    const overlay = {} as HTMLCanvasElement
    s.live = { overlay } as NonNullable<Studio['live']>
    assert.equal(s.wetnessSurface(), overlay)
    s.current.opacity = 0
    assert.equal(s.wetnessSurface(), undefined)
    s.current.opacity = 100
    s.live = undefined
    assert.equal(s.dirty, true)
    assert.equal(s.wetnessSurface(), guide)
    assert.equal(guide.tiles.size, 0)
    s.render()
    assert.deepEqual(guide.tiles.get(0), pixels)
    s.showWater(false)
    assert.equal(s.wetnessSurface(), undefined)
  } finally {
    keys.forEach((key, i) => {
      if (before[i]) Object.defineProperty(globalThis, key, before[i]!)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
})
