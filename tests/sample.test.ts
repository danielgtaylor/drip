import test from 'node:test'
import assert from 'node:assert/strict'
import { loadSample, Studio } from '../src/studio.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// An image whose decode() settles as a test says. naturalWidth stays 0 so
// every loadSample() starts over.
let decode: (img: FakeImage) => Promise<void>
class FakeImage {
  decoded = false
  src = ''
  decode() {
    return decode(this).then(() => void (this.decoded = true))
  }
}

type Page = { hidden: boolean; show: () => void; drawn: () => unknown }
async function withPage(hidden: boolean, run: (page: Page) => Promise<void>) {
  const keys = ['document', 'ImageData', 'Image', 'window'] as const
  const original = keys.map((k) => Object.getOwnPropertyDescriptor(globalThis, k))
  let image: unknown
  const ctx = {
    createPattern() {},
    fillRect() {},
    putImageData() {},
    clearRect() {},
    drawImage: (img: unknown) => void (image = img),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
  }
  const listeners = new Set<() => void>()
  const document = {
    hidden,
    baseURI: 'http://drip.test/',
    createElement: () => ({ getContext: () => ctx }),
    addEventListener: (_type: string, f: () => void) => void listeners.add(f),
  }
  const page: Page = {
    get hidden() {
      return document.hidden
    },
    show() {
      document.hidden = false
      for (const f of [...listeners]) {
        listeners.delete(f)
        f()
      }
    },
    drawn() {
      new Studio({ name: 'Sample', sample: true, width: 64, height: 64, paper: 'cold' })
      return image
    },
  }
  try {
    Object.assign(globalThis, { document, ImageData: class {}, Image: FakeImage, window: {} })
    await run(page)
  } finally {
    keys.forEach((k, i) => {
      if (original[i]) Object.defineProperty(globalThis, k, original[i]!)
      else Reflect.deleteProperty(globalThis, k)
    })
  }
}

test('a background tab waits for its picture to decode instead of opening blank', () =>
  withPage(true, async (page) => {
    let finish = () => {}
    decode = () => new Promise<void>((done) => void (finish = done))
    let settled = ''
    const loading = loadSample(30).then(
      () => void (settled = 'opened'),
      () => void (settled = 'failed'),
    )
    // Well past the bound, and still neither blank nor failed.
    await wait(120)
    assert.equal(settled, '')
    page.show()
    finish()
    await loading
    assert.equal(settled, 'opened')
    assert.ok((page.drawn() as FakeImage).decoded)
  }))

test('a page in view still gives up on a picture that never decodes', () =>
  withPage(false, async () => {
    decode = () => new Promise<void>(() => {})
    await assert.rejects(loadSample(30), /timed out/)
  }))

test('a picture that can’t be decoded fails, in view or once the tab is shown', () =>
  withPage(false, async (page) => {
    decode = () => wait(5).then(() => Promise.reject(Error('EncodingError')))
    await assert.rejects(loadSample(30), /EncodingError/)
    // Hidden, the same failure waits for the tab and then reports.
    Object.assign(globalThis.document, { hidden: true })
    let failed = false
    const loading = loadSample(30).catch(() => void (failed = true))
    await wait(60)
    assert.equal(failed, false)
    page.show()
    await loading
    assert.equal(failed, true)
  }))
