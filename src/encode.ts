export const printScales = (width: number, height: number) =>
  [1, 2, 4].filter((n) => width * height * n * n <= 35000000)

// Older iOS versions accept a canvas past their size limit, then discard
// everything drawn to it. Find out from its far corner before rendering a
// whole print. The last band covers the test pixel.
export function holdsPixels(ctx: CanvasRenderingContext2D, width: number, height: number) {
  try {
    ctx.fillRect(width - 1, height - 1, 1, 1)
    return ctx.getImageData(width - 1, height - 1, 1, 1).data[3] === 255
  } catch {
    return false
  }
}

// Opaque RGB. The paper has already been composited under every layer.
// Write one continuous zlib stream across the IDAT chunks. No export ever
// needs a full-size PNG canvas or a copy of the entire uncompressed image.
const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let j = 0; j < 8; j++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0)
  return n
})
function chunk(type: string, data: Uint8Array<ArrayBuffer>) {
  const bytes = new Uint8Array(data.length + 12)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, data.length)
  for (let j = 0; j < 4; j++) bytes[j + 4] = type.charCodeAt(j)
  bytes.set(data, 8)
  let crc = 0xffffffff
  for (let j = 4; j < bytes.length - 4; j++) crc = (crc >>> 8) ^ table[(crc ^ bytes[j]) & 255]
  view.setUint32(bytes.length - 4, ~crc)
  return bytes
}
export function pngStream(width: number, height: number) {
  const header = new Uint8Array(13),
    size = new DataView(header.buffer)
  size.setUint32(0, width)
  size.setUint32(4, height)
  header.set([8, 2], 8)
  const ppm = new Uint8Array(9),
    density = new DataView(ppm.buffer)
  density.setUint32(0, 11811)
  density.setUint32(4, 11811)
  ppm[8] = 1
  const parts: BlobPart[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('sRGB', new Uint8Array(1)),
    chunk('pHYs', ppm),
  ]
  const stream = new CompressionStream('deflate')
  const writer = stream.writable.getWriter()
  const done = stream.readable.pipeTo(
    new WritableStream({
      write(bytes) {
        parts.push(chunk('IDAT', bytes))
      },
    }),
  )
  let rows = 0
  return {
    async write(band: ImageData) {
      if (band.width !== width || rows + band.height > height) throw Error('Invalid strip')
      const packed = new Uint8Array((width * 3 + 1) * band.height)
      const a = band.data
      let j = 0,
        i = 0
      for (let row = 0; row < band.height; row++) {
        packed[j++] = 1 // Sub predictor, reset at the beginning of each scanline
        let r = 0,
          g = 0,
          b = 0
        for (let x = 0; x < width; x++, i += 4) {
          packed[j++] = a[i] - r
          packed[j++] = a[i + 1] - g
          packed[j++] = a[i + 2] - b
          r = a[i]
          g = a[i + 1]
          b = a[i + 2]
        }
      }
      rows += band.height
      await writer.write(packed)
    },
    async finish() {
      await writer.close()
      await done
      if (rows !== height) throw Error('Incomplete image')
      parts.push(chunk('IEND', new Uint8Array()))
      return new Blob(parts, { type: 'image/png' })
    },
  }
}

export async function printJPEG(c: HTMLCanvasElement, highResolution = false) {
  const blob = await new Promise<Blob>((ok, fail) =>
    c.toBlob(
      (b) => (b?.type === 'image/jpeg' ? ok(b) : fail(Error('JPEG encoding failed'))),
      'image/jpeg',
      // At lower settings WebKit subsamples colour 2×2, even at 99%.
      // Preserve individual coloured grains and narrow reflected lines.
      highResolution ? 1 : 0.97,
    ),
  )
  // Browsers can supply their own 72/96 dpi JFIF or EXIF density. Keep
  // colour profiles while replacing only the browser-generated metadata.
  // Only inspect the marker headers. A full-resolution JPEG can be
  // tens of megabytes and its compressed pixels are already in the Blob.
  let offset = 0
  let bytes = new Uint8Array(await blob.slice(0, 256).arrayBuffer())
  if (bytes[0] !== 255 || bytes[1] !== 216) throw Error('Invalid JPEG')
  const parts: BlobPart[] = [
    new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 2, 1, 1, 44, 1, 44, 0, 0]),
  ]
  let pos = 2
  while (pos + 4 <= blob.size) {
    if (pos + 4 > offset + bytes.length) {
      offset = pos
      bytes = new Uint8Array(await blob.slice(pos, pos + 256).arrayBuffer())
    }
    const j = pos - offset,
      marker = bytes[j + 1]
    if (bytes[j] !== 255 || marker < 224 || marker > 239) break
    const end = pos + 2 + bytes[j + 2] * 256 + bytes[j + 3]
    if (end < pos + 4 || end > blob.size) throw Error('Invalid JPEG metadata')
    if (marker > 225) parts.push(blob.slice(pos, end))
    pos = end
  }
  parts.push(blob.slice(pos))
  return new Blob(parts, { type: 'image/jpeg' })
}
