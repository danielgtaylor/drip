import { printer } from './gpu/print.js'
import { canvas, type Sheet, type Studio } from './studio.ts'
import { clamp, type Light } from './materials.ts'
import { printPaper, type PrintPaper } from './printPaper.ts'
import { paintGuide, coverageRow } from './printPaint.ts'
import { BOUND, M, R, G, B, offset } from './paint.ts'
import { holdsPixels, pngStream, printJPEG, printScales } from './encode.ts'
import { printPNG } from './files.ts'

export { printScales }
export type Format = 'png' | 'jpg'

// Match the B-spline and local two-opacity fit in proof.wgsl on devices
// without WebGPU. Work on the already lit, premultiplied layer colour.
function weights(f: number, w: Float32Array) {
  w[0] = 0.5 * (0.5 - f) ** 2
  w[1] = 0.75 - f * f
  w[2] = 0.5 * (0.5 + f) ** 2
}

function furrows(stock: PrintPaper, x: number, y: number, gx: number, gy: number, light: Light) {
  const coherence = Math.sqrt(gx * gx + gy * gy)
  if (coherence < 0.14) return 0
  const nx = Math.sqrt(clamp(0.5 + (0.5 * gx) / coherence)),
    ny = (gy < 0 ? -1 : 1) * Math.sqrt(clamp(0.5 - (0.5 * gx) / coherence))
  const { size, pixels } = stock,
    mask = size - 1
  let relief = 0
  for (let k = -5; k <= 5; k++) {
    const i = 4 * ((Math.floor(y + nx * k + 0.5) & mask) * size + (Math.floor(x - ny * k + 0.5) & mask))
    relief += (nx * (pixels[i + 1] - 128) + ny * (pixels[i + 2] - 128)) * (6 - Math.abs(k))
  }
  return -relief * coherence * (nx * light.x + ny * light.y) * 0.0026
}

export function cpuBand(
  sheet: Sheet,
  y: number,
  rows: number,
  scale: number,
  stock: PrintPaper,
  light: Light,
  start = 0,
  width = sheet.layer.width * scale,
) {
  const { layer, canvas: source } = sheet
  // Two cells for the displaced footprint, three more for orientation.
  const top = Math.max(0, Math.floor(y / scale) - 5)
  const h = Math.min(layer.height, Math.ceil((y + rows) / scale) + 5) - top
  const left = Math.max(0, Math.floor(start / scale) - 5)
  const w = Math.min(layer.width, Math.ceil((start + width) / scale) + 5) - left
  const input = source.getContext('2d')!.getImageData(left, top, w, h).data
  const guide = paintGuide(layer, top, h, left, w)
  const tone = new Float32Array(w * h)
  const stain = new Uint8ClampedArray(w * h)
  let hasOil = false
  for (let row = 0; row < h; row++)
    for (let x = 0; x < w; x++) {
      const sy = top + row
      const p = row * w + x
      const tile = layer.at(left + x, sy)
      let v = input[4 * p + 3] / 255
      if (tile) {
        const i = offset(left + x, sy),
          c = tile.data,
          m = c[i + M]
        const body = guide[p * 4 + 3] / 255
        if (body) hasOil = true
        if (body && m > 0) {
          // Oil is already opaque. Use absorption by the glaze to
          // distinguish a coloured bead from a bare patch of paste.
          const dye = Math.max(c[i + R], c[i + G], c[i + B]) / Math.max(1, m)
          v *= 1 - 0.68 * body * (1 - Math.exp(-dye))
        }
        stain[p] = (255 * (c[i + BOUND] < 0 ? m : c[i + BOUND])) / Math.max(0.00001, m)
      }
      tone[p] = v
    }
  const image = new ImageData(width, rows)
  rasterize(image, { input, guide, tone, stain, w, h, top, left, hasOil }, stock, light, scale, y, start)
  return image
}

interface PaintRows {
  input: Uint8ClampedArray
  guide: Uint8ClampedArray
  tone: Float32Array
  stain: Uint8ClampedArray
  w: number
  h: number
  top: number
  left: number
  hasOil: boolean
}

// Keep the inner loop separate from canvas readback and material lookup.
function rasterize(
  image: ImageData,
  source: PaintRows,
  stock: PrintPaper,
  light: Light,
  scale: number,
  y: number,
  start: number,
) {
  const { input, guide, tone, stain, w, h, top } = source
  const { data, width, height: rows } = image
  const power = (((light.depth ?? 50) / 50) * light.shadow) / 55
  const { size, pixels, depth } = stock
  const wx = new Float32Array(3),
    wy = new Float32Array(3)
  const coverage = source.hasOil ? new Float32Array(w + 2) : undefined
  for (let row = 0, i = 0; row < rows; row++) {
    const py = y + row
    const v0 = (py + 0.5) / scale - 0.5 - top
    if (coverage) coverageRow(guide, w, h, v0, coverage)
    for (let x = start; x < start + width; x++, i += 4) {
      const j = 4 * ((py & (size - 1)) * size + (x & (size - 1)))
      const sx = (pixels[j + 1] - 128) / 128,
        sy = (pixels[j + 2] - 128) / 128
      const u = (x + 0.5) / scale - 0.5 - source.left
      let warp = depth * 0.26
      if (coverage) {
        const ix = Math.floor(u)
        const coat = coverage[ix + 1] + (coverage[ix + 2] - coverage[ix + 1]) * (u - ix)
        warp *= 1 - (0.73 / 255) * coat
      }
      const px = u + sx * warp
      const v = v0 + sy * warp
      const cx = Math.floor(px + 0.5) | 0,
        cy = Math.floor(v + 0.5) | 0
      weights(px - cx, wx)
      weights(v - cy, wy)
      let r = 0,
        g = 0,
        b = 0,
        a = 0,
        mean = 0,
        second = 0,
        third = 0,
        ra = 0,
        ga = 0,
        ba = 0,
        aa = 0,
        axisX = 0,
        axisY = 0,
        trap = 0,
        oil = 0,
        wash = 0
      for (let dy = 0; dy < 3; dy++) {
        const line = clamp(cy + dy - 1, 0, h - 1) * w
        for (let dx = 0; dx < 3; dx++) {
          const q = line + clamp(cx + dx - 1, 0, w - 1)
          const alpha = input[q * 4 + 3]
          if (!alpha) continue
          const weight = wx[dx] * wy[dy]
          const k = weight * alpha,
            v = tone[q]
          const rr = k * input[q * 4],
            gg = k * input[q * 4 + 1],
            bb = k * input[q * 4 + 2]
          a += k
          r += rr
          g += gg
          b += bb
          mean += weight * v
          second += weight * v * v
          third += weight * v * v * v
          aa += k * v
          ra += rr * v
          ga += gg * v
          ba += bb * v
          const m = q * 4
          const body = guide[m + 3]
          if (body) {
            axisX += weight * (guide[m] - 128)
            axisY += weight * (guide[m + 1] - 128)
            oil += k * body
          }
          trap += k * guide[m + 2]
          wash += k * stain[q]
        }
      }
      if (a < 0.1) continue
      const film = oil / (255 * a),
        dry = wash / (255 * a)
      const tooth = (pixels[j] - 128) / 128,
        fleck = (pixels[j + 3] - 128) / 128
      const clump = (pixels[4 * (((py >> 1) & (size - 1)) * size + ((x >> 1) & (size - 1))) + 3] - 128) / 128
      // Match the two-opacity model in proof.wgsl. Apply one gain to
      // premultiplied colour and alpha so edges retain their hue.
      const variance = Math.max(0, second - mean * mean)
      const skew = third - mean * (3 * variance + mean * mean)
      const separation = Math.sqrt(skew * skew + 4 * variance * variance * variance)
      const q = 0.5 - (0.5 * skew) / Math.max(1e-8, separation)
      const breakup = (0.45 * clump + 0.3 * fleck - 0.32 * tooth) * dry
      const shift = (1.5 * breakup - 0.65 * tooth) * depth * (1 - film) + film * breakup * 1.8
      const t = clamp((q + shift * q * (1 - q) - 0.26) / 0.48)
      const contrast =
        (0.86 * (t * t * (3 - 2 * t) - q) * separation) / Math.max(0.000002, variance * variance)
      const gain = clamp(contrast, -1 / Math.max(0.001, 1 - mean), 1 / Math.max(0.001, mean))
      const scatter =
        depth * (tooth * 0.13 - fleck * 0.07) * (1 - film) -
        breakup * (0.12 + 0.4 * clamp((3 * trap) / (255 * a)))
      const glint = film
        ? power *
          film *
          (furrows(stock, x, py, axisX / 127, axisY / 127, light) - 5 * (sx * light.x + sy * light.y))
        : 0
      r += gain * (ra - mean * r)
      g += gain * (ga - mean * g)
      b += gain * (ba - mean * b)
      a += gain * (aa - mean * a)
      if (a < 0.1) continue
      data[i + 3] = a
      data[i] = finish(r / a, scatter, glint)
      data[i + 1] = finish(g / a, scatter, glint)
      data[i + 2] = finish(b / a, scatter, glint)
    }
  }
}

function finish(c: number, scatter: number, glint: number) {
  return c + glint + scatter * Math.min(c, 255 - c)
}

export function paperBand(
  ctx: CanvasRenderingContext2D,
  studio: Studio,
  stock: PrintPaper,
  x: number,
  y: number,
  width: number,
  rows: number,
) {
  const { light, size } = stock
  const scale = size / 256
  ctx.globalAlpha = 1
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(studio.base, -x, -y, studio.spec.width * scale, studio.spec.height * scale)
  const base = ctx.getImageData(0, 0, width, rows)
  const a = base.data
  for (let i = 0, row = 0; row < rows; row++)
    for (let col = x; col < width + x; col++, i += 4) {
      const f = light[((y + row) & (size - 1)) * size + (col & (size - 1))]
      a[i] += f
      a[i + 1] += f
      a[i + 2] += f
    }
  ctx.putImageData(base, 0, 0)
}

export async function exportImage(
  studio: Studio,
  scale: number,
  format: Format,
  progress?: (fraction: number) => void,
) {
  const { width: w, height: h } = studio.spec
  if (!printScales(w, h).includes(scale)) throw Error('Print size exceeds 35 megapixels')
  await studio.live?.ready()
  studio.render()
  const width = w * scale,
    height = h * scale
  if (scale === 1) return format === 'jpg' ? printJPEG(studio.composite()) : printPNG(studio.composite())
  const sheets = studio.sheets.filter((s) => s.visible && s.opacity > 0 && (s.layer.tiles.size || studio.live?.display(s)))
  const rows = Math.min(height, Math.max(32, Math.floor(1048576 / width / scale) * scale))
  const band = canvas(width, rows),
    paint = canvas(width, rows)
  const ctx = band.getContext('2d', { willReadFrequently: true })!,
    layer = paint.getContext('2d', { willReadFrequently: true })!
  const png =
    format === 'png' && typeof CompressionStream !== 'undefined' ? pngStream(width, height) : undefined
  // JPEG uses the platform encoder. The canvas is released immediately.
  const output = png ? undefined : canvas(width, height)
  const target = output?.getContext('2d')
  if (output && !(target && holdsPixels(target, width, height))) {
    output.width = band.width = paint.width = 0
    throw Error('Image too large for this device')
  }
  const stock = printPaper(studio.paper, scale)
  const job = await printer(studio, sheets, scale, rows, stock).catch((e) => {
    console.warn('Using CPU export', e)
    return undefined
  })
  try {
    if (!job && studio.live) {
      await studio.live.sync(true)
      studio.render()
    }
    for (let y = 0; y < height; y += rows) {
      const n = Math.min(rows, height - y)
      paperBand(ctx, studio, stock, 0, y, width, n)
      for (const sheet of sheets) {
        const image = (await job?.render(sheet, y, n)) ?? cpuBand(sheet, y, n, scale, stock, studio.light)
        layer.putImageData(image, 0, 0)
        ctx.globalAlpha = sheet.opacity / 100
        ctx.drawImage(paint, 0, 0, width, n, 0, 0, width, n)
      }
      if (png) await png.write(ctx.getImageData(0, 0, width, n))
      else target!.drawImage(band, 0, y)
      progress?.((y + n) / height)
      await new Promise<void>((done) => setTimeout(done, 0))
    }
    if (png) return await png.finish()
    return format === 'jpg' ? await printJPEG(output!, true) : await printPNG(output!)
  } finally {
    job?.close()
    band.width = paint.width = 0
    if (output) output.width = 0
  }
}
