import { canvas, type Studio } from './studio.ts'
import { visibleCrop, showCrop } from './viewport.ts'
import { cpuBand, paperBand } from './print.ts'
import { preparePaper, type PrintPaper } from './printPaper.ts'

// WebKit over local HTTP and browsers without WebGPU can still inspect
// dry details. Interrupt on any new mark, camera motion or water step.
export function cpuZoom(studio: Studio, art: HTMLElement, target: HTMLCanvasElement) {
  const { width, height } = studio.spec
  const screen = art.closest('.surface')!
  const paper = new Map<number, PrintPaper>()
  let id = studio.paper
  let timer = 0,
    generation = 0
  let closed = false
  function invalidate() {
    generation++
    clearTimeout(timer)
    target.hidden = true
    delete target.dataset.scale
  }
  function request() {
    if (closed) return
    invalidate()
    if (document.hidden || studio.activeStroke) return
    timer = window.setTimeout(
      () =>
        refine(generation).catch((error) => {
          console.warn('Could not refine zoom', error)
          close()
        }),
      140,
    )
  }
  async function refine(ticket: number) {
    if (studio.dirty || studio.live) return
    const crop = visibleCrop(
      width,
      height,
      art.getBoundingClientRect(),
      screen.getBoundingClientRect(),
      devicePixelRatio,
      3_200_000,
    )
    if (!crop) return
    const { x, y, w, h, scale } = crop
    const alive = () => ticket === generation && !studio.activeStroke && !studio.live && !studio.dirty
    if (studio.paper !== id) {
      id = studio.paper
      paper.clear()
    }
    const stock = paper.get(scale) ?? (await preparePaper(id, scale, alive))
    if (!stock || !alive()) return
    paper.set(scale, stock)
    target.width = w
    target.height = h
    const output = target.getContext('2d')!
    const rows = Math.max(4, Math.floor(24000 / w))
    const band = canvas(w, rows),
      paint = canvas(w, rows)
    const ctx = band.getContext('2d', { willReadFrequently: true })!
    const layer = paint.getContext('2d')!
    const visible = studio.sheets.filter((s) => s.visible && s.opacity && s.layer.tiles.size)
    // A MessageChannel lets input run between strips without paying the
    // nested timeout penalty or waiting an entire display frame per strip.
    const tasks = new MessageChannel()
    try {
      for (let top = 0; top < h && alive(); top += rows) {
        const n = Math.min(rows, h - top)
        paperBand(ctx, studio, stock, x, y + top, w, n)
        for (const s of visible) {
          layer.putImageData(cpuBand(s, y + top, n, scale, stock, studio.light, x, w), 0, 0)
          ctx.globalAlpha = s.opacity / 100
          ctx.drawImage(paint, 0, 0)
        }
        output.drawImage(band, 0, top)
        await new Promise<void>((resolve) => {
          tasks.port1.onmessage = () => resolve()
          tasks.port2.postMessage(0)
        })
      }
      if (alive()) showCrop(target, crop, width, height)
    } finally {
      tasks.port1.close()
      tasks.port2.close()
      band.width = paint.width = 0
    }
  }
  function close() {
    closed = true
    invalidate()
    observer.disconnect()
    document.removeEventListener('visibilitychange', request)
    target.width = target.height = 1
  }
  const observer = new ResizeObserver(request)
  observer.observe(art)
  observer.observe(screen)
  document.addEventListener('visibilitychange', request)
  return { request, close }
}
