import test from 'node:test'
import assert from 'node:assert/strict'
import { inflateSync, crc32 } from 'node:zlib'
import { holdsPixels, pngStream, printJPEG, printScales } from '../src/encode.ts'
import { Layer, N, offset, OIL, STRIDE } from '../src/paint.ts'
import { paintGuide } from '../src/printPaint.ts'
import { printPaper } from '../src/printPaper.ts'

test('offer complete print sizes up to 35 MP without cropping the painting', () => {
  assert.deepEqual(printScales(1800, 1200), [1, 2, 4])
  assert.deepEqual(printScales(1250, 1750), [1, 2, 4])
  assert.deepEqual(printScales(1250, 1751), [1, 2])
  assert.deepEqual(printScales(3000, 2000), [1, 2])
})

test('a canvas that discards or refuses pixels is caught before rendering a print', () => {
  const drawn: number[][] = []
  const ctx = (read: () => number) => ({
    fillRect: (...at: number[]) => { drawn.push(at) },
    getImageData: () => ({ data: [0, 0, 0, read()] }),
  }) as unknown as CanvasRenderingContext2D
  assert.equal(holdsPixels(ctx(() => 255), 7200, 4800), true)
  assert.deepEqual(drawn, [[7199, 4799, 1, 1]])
  assert.equal(holdsPixels(ctx(() => 0), 7200, 4800), false)
  assert.equal(holdsPixels(ctx(() => { throw Error('Out of memory') }), 7200, 4800), false)
})

test('a failed JPEG is reported instead of returning another format', async () => {
  for (const blob of [null, new Blob(['x'], { type: 'image/png' })])
    await assert.rejects(printJPEG({ toBlob: (done: BlobCallback) => done(blob) } as HTMLCanvasElement), /JPEG encoding failed/)
})

test('PNG bands share one stream, reset the predictor, and retain 300 dpi', async () => {
  const out = pngStream(2, 3)
  const band = (height: number) =>
    ({
      width: 2,
      height,
      data: Uint8ClampedArray.from(
        Array.from({ length: height }, () => [30, 4, 255, 255, 20, 6, 0, 255]).flat(),
      ),
    }) as ImageData
  await out.write(band(2))
  await out.write(band(1))
  const bytes = Buffer.from(await (await out.finish()).arrayBuffer())
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG')
  const parts: Buffer[] = []
  let density = false
  for (let i = 8; i < bytes.length; ) {
    const size = bytes.readUInt32BE(i),
      type = bytes.subarray(i + 4, i + 8).toString()
    const data = bytes.subarray(i + 8, i + 8 + size)
    assert.equal(bytes.readUInt32BE(i + 8 + size), crc32(bytes.subarray(i + 4, i + 8 + size)))
    if (type === 'pHYs') {
      density = true
      assert.equal(data.readUInt32BE(0), 11811)
      assert.equal(data.readUInt32BE(4), 11811)
      assert.equal(data[8], 1)
    }
    if (type === 'IDAT') parts.push(data)
    i += size + 12
  }
  assert.ok(density)
  assert.deepEqual([...inflateSync(Buffer.concat(parts))], Array(3).fill([1, 30, 4, 255, 246, 2, 1]).flat())
})

test('JPEG print metadata replaces browser density without discarding the colour profile', async () => {
  // The ICC profile crosses the initial header read. Discard a later
  // density marker and leave both the profile and scan data intact.
  const profile = [255, 226, 1, 2, ...Array(256).fill(9)]
  const scan = [255, 218, 0, 2, 1, 2, 3, 255, 217]
  const file = new Blob(
    [
      new Uint8Array([
        255,
        216,
        255,
        224,
        0,
        4,
        1,
        2,
        255,
        225,
        0,
        3,
        0,
        ...profile,
        255,
        225,
        0,
        3,
        8,
        ...scan,
      ]),
    ],
    {
      type: 'image/jpeg',
    },
  )
  const quality: number[] = []
  const fake = {
    toBlob: (done: (blob: Blob) => void, _type: string, q: number) => {
      quality.push(q)
      done(file)
    },
  } as HTMLCanvasElement
  const out = Buffer.from(await (await printJPEG(fake)).arrayBuffer())
  assert.equal(out[13], 1)
  assert.equal(out.readUint16BE(14), 300)
  assert.equal(out.readUint16BE(16), 300)
  assert.deepEqual([...out.subarray(20)], [...profile, ...scan])
  await printJPEG(fake, true)
  assert.deepEqual(quality, [0.97, 1])
})

test('paper fibres stay in place between print sizes and resolve inside one source pixel', () => {
  const fine = printPaper('cold', 4)
  const medium = printPaper('cold', 2)
  assert.equal(fine.size, medium.size * 2)
  let variation = 0
  for (let y = 0; y < medium.size; y += 11) {
    for (let x = 0; x < medium.size; x += 9) {
      const i = y * medium.size + x
      const j = 2 * (y * fine.size + x)
      const a = fine.light
      const mean = (a[j] + a[j + 1] + a[j + fine.size] + a[j + fine.size + 1]) / 4
      assert.ok(Math.abs(mean - medium.light[i]) <= 1)
      if (Math.abs(a[j] - a[j + 1]) > 2) variation++
    }
  }
  assert.ok(variation > 300)
})

test('paint guide follows grooves across tile and strip boundaries and retains pigment traps', () => {
  const w = 93,
    h = 83
  for (const vertical of [true, false]) {
    const layer = new Layer(w, h)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const tile = layer.at(x, y) ?? layer.touch(layer.key(x, y))
        tile.oil ??= new Float32Array(4 * N)
        tile.traps ??= new Uint8Array(N)
        const i = offset(x, y)
        tile.data[i + OIL] = 0.6 + 0.23 * Math.cos(((vertical ? x : y) - 64) * 0.55)
        tile.traps[i / STRIDE] = (x + 2 * y) & 255
      }
    const guide = paintGuide(layer)
    // Check both flanks of a ridge. The underlying gradients reverse
    // sign across the summit but the strand axis should stay the same.
    for (const d of [-2, 2]) {
      const x = vertical ? 64 + d : 64,
        y = vertical ? 64 : 64 + d
      const p = (y * w + x) * 4
      assert.ok(vertical ? guide[p] > 220 : guide[p] < 36)
      assert.equal(guide[p + 1], 128)
      assert.equal(guide[p + 2], x + 2 * y)
      assert.equal(guide[p + 3], 255)
    }
    const crop = paintGuide(layer, 55, 20, 51, 31)
    for (let y = 60; y < 70; y++) {
      const start = ((y - 55) * 31 + 5) * 4
      const original = (y * w + 56) * 4
      assert.deepEqual(crop.subarray(start, start + 21 * 4), guide.subarray(original, original + 21 * 4))
    }
    const band = paintGuide(layer, 55, 20)
    assert.deepEqual(band.subarray(5 * w * 4, 15 * w * 4), guide.subarray(60 * w * 4, 70 * w * 4))
  }
})
