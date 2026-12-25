import { clamp, type Vec } from './materials.ts'

export type View = Vec & { zoom: number }

// The point on the painting under the initial midpoint follows both
// fingers. With a stationary midpoint the same math anchors a trackpad pinch.
export function transformView(initial: View, origin: Vec, to: Vec, factor: number): View {
  const zoom = clamp(initial.zoom * factor, 0.25, 10)
  return {
    x: to.x - ((origin.x - initial.x) * zoom) / initial.zoom,
    y: to.y - ((origin.y - initial.y) * zoom) / initial.zoom,
    zoom,
  }
}

type Scroll = Pick<WheelEvent, 'ctrlKey' | 'metaKey' | 'deltaMode' | 'deltaX' | 'deltaY'>

export function pansCanvas(e: Scroll, precise?: boolean) {
  // Chromium reports pinches as Ctrl-wheel. AppKit can identify a
  // precision scroll exactly. On the web, preserve conventional wheel
  // notches and treat continuous pixel deltas on either axis as panning.
  if (e.ctrlKey || e.metaKey || e.deltaMode !== 0) return false
  if (precise !== undefined) return precise
  return !!e.deltaX || !!(e.deltaY % 100 && e.deltaY % 120)
}

type Box = { left: number; top: number; width: number; height: number }
export type Crop = { x: number; y: number; w: number; h: number; scale: number }

// Round outwards in print pixels. Quantizing the extent keeps the ring
// allocation stable during small changes in zoom or fractional pan.
export function visibleCrop(
  width: number,
  height: number,
  art: Box,
  viewport: Box,
  pixelRatio: number,
  budget: number,
): Crop | undefined {
  const sx = art.width / width,
    sy = art.height / height
  const density = Math.min(sx, sy) * pixelRatio
  if (density < 1.12 || sx <= 0 || sy <= 0) return
  const left = (viewport.left - art.left) / sx,
    top = (viewport.top - art.top) / sy
  const right = Math.min(width, left + viewport.width / sx)
  const bottom = Math.min(height, top + viewport.height / sy)
  if (right <= Math.max(0, left) || bottom <= Math.max(0, top)) return
  for (const scale of density >= 2.45 ? [4, 2] : [2]) {
    const x0 = Math.max(0, Math.floor(left * scale)),
      y0 = Math.max(0, Math.floor(top * scale))
    const w = Math.min(width * scale, Math.ceil((right * scale - x0) / 128) * 128)
    const h = Math.min(height * scale, Math.ceil((bottom * scale - y0) / 128) * 128)
    if (w * h <= budget)
      return { x: Math.min(x0, width * scale - w), y: Math.min(y0, height * scale - h), w, h, scale }
  }
}

// Overlapping pixels keep the same address modulo the output dimensions.
// A diagonal pan exposes two disjoint rectangles, in either direction.
export function exposed(previous: Vec | undefined, x: number, y: number, w: number, h: number) {
  if (!previous) return [[w, h, x, y]]
  const dx = x - previous.x,
    dy = y - previous.y
  if (Math.abs(dx) >= w || Math.abs(dy) >= h) return [[w, h, x, y]]
  const areas = []
  if (dx) areas.push([Math.abs(dx), h, dx > 0 ? x + w - dx : x, y])
  if (dy) areas.push([w - Math.abs(dx), Math.abs(dy), Math.max(x, previous.x), dy > 0 ? y + h - dy : y])
  return areas
}

// Output pixels around a changed rectangle of cells, as in exposed(). The
// pigment warp, the filters and the slopes reach less than 6 cells.
export const halo = 6
export function changed({ x, y, w, h, scale }: Crop, [left, top, right, bottom]: number[]) {
  const x0 = Math.max(x, (left - halo) * scale), x1 = Math.min(x + w, (right + halo) * scale)
  const y0 = Math.max(y, (top - halo) * scale), y1 = Math.min(y + h, (bottom + halo) * scale)
  return x1 > x0 && y1 > y0 ? [[x1 - x0, y1 - y0, x0, y0]] : []
}

// A shadow reaches 32 cells. A few extra cells cover filtered normals
// and pigment. Keep one further tile in reserve to amortize small pans.
export function tileWindow(cols: number, rows: number, crop: Crop, pad = 40) {
  const { x, y, w, h, scale } = crop
  const left = Math.max(0, Math.floor((x / scale - pad) / 64))
  const top = Math.max(0, Math.floor((y / scale - pad) / 64))
  const right = Math.min(cols, Math.ceil(((x + w) / scale + pad) / 64))
  const bottom = Math.min(rows, Math.ceil(((y + h) / scale + pad) / 64))
  const keys = []
  for (let j = top; j < bottom; j++) for (let i = left; i < right; i++) keys.push(j * cols + i)
  return { keys, left, top, right, bottom }
}

export function showCrop(
  target: HTMLCanvasElement,
  { x, y, w, h, scale }: Crop,
  width: number,
  height: number,
) {
  const style = target.style
  style.left = (x / (width * scale)) * 100 + '%'
  style.top = (y / (height * scale)) * 100 + '%'
  style.width = (w / (width * scale)) * 100 + '%'
  style.height = (h / (height * scale)) * 100 + '%'
  target.dataset.scale = String(scale)
  target.hidden = false
}
