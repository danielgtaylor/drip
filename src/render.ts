import { Layer, N, OIL, SIDE, STRIDE, Tile, W } from './paint.ts'
import { papers } from './materials.ts'
import { showIntercoat, showThrough } from './oil.ts'
import { prepareEnvironment } from './environment.ts'
import type { Light, Paper } from './materials.ts'
import {
  borderPtr,
  finishes,
  shadowPtr,
  waterPtr,
  cellPtr,
  dampPtr,
  oilPtr,
  paperStainPtr,
  engine,
  floats,
  pixelBytes,
  prepare,
} from './kernel.ts'

// Include the neighboring paint in the light's path, even if it lies
// across a diagonal tile boundary. Only copy the narrow overlapping strips.
const pad = 32,
  pitch = SIDE + 2 * pad
const empty = new Float32Array(N * STRIDE)
function heightField(layer: Layer, t: Tile, halo: number) {
  let used = 0
  for (let dy = -SIDE; dy <= SIDE; dy += SIDE)
    for (let dx = -SIDE; dx <= SIDE; dx += SIDE) {
      const neighbor = dx || dy ? layer.at(t.x + dx, t.y + dy) : t
      if (!neighbor?.oil) continue
      if (!used) {
        used = 1
        floats.fill(0, borderPtr, borderPtr + pitch * pitch)
      }
      if (neighbor.body) used = 2
      const firstX = Math.max(-halo, dx),
        lastX = Math.min(SIDE + halo, dx + SIDE)
      const lastY = Math.min(SIDE + halo, dy + SIDE)
      const src = neighbor.data
      for (let y = Math.max(-halo, dy); y < lastY; y++) {
        let i = ((y - dy) * SIDE + firstX - dx) * STRIDE + OIL
        let j = borderPtr + (y + pad) * pitch + firstX + pad
        for (let x = firstX; x < lastX; x++, i += STRIDE) floats[j++] = src[i]
      }
    }
  return used
}

// The kernel writes four adjacent samples at a time. Only the requested
// rectangle of pixelBytes is valid on return. X bounds must be 4-aligned.
function shadeTile(
  layer: Layer,
  t: Tile,
  id: Paper,
  light: Light,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  key?: number,
) {
  prepare(id)
  floats.set(t.data, cellPtr)
  // Keep buried color separate. Only the wash on top filters oil highlights.
  if (t.stain) floats.set(t.stain, paperStainPtr)
  if (t.damp) floats.set(t.damp, dampPtr)
  if (t.oil) floats.set(t.oil, oilPtr)
  if (t.ground && t.oil)
    for (let y = y0; y < y1; y++)
      for (let q = y * SIDE + x0; q < y * SIDE + x1; q++) {
        showThrough(t, q, floats, oilPtr + 4 * q)
        if (t.intercoat) showIntercoat(t, q, floats, cellPtr + q * STRIDE)
      }
  if (t.body) finishes.set(t.body)
  // Sample the continuous film at tile edges too, so wet highlights
  // cross tile seams at the same angle as the rest of the wash.
  const active = layer.active.has(key ?? layer.key(t.x, t.y))
  if (active) {
    const left = layer.at(t.x - 1, t.y)?.data,
      right = layer.at(t.x + SIDE, t.y)?.data
    const up = layer.at(t.x, t.y - 1)?.data,
      down = layer.at(t.x, t.y + SIDE)?.data
    for (let i = 0; i < SIDE; i++) {
      floats[waterPtr + i] = left?.[(i * SIDE + 63) * STRIDE + W] ?? 0
      floats[waterPtr + 64 + i] = right?.[i * SIDE * STRIDE + W] ?? 0
      floats[waterPtr + 128 + i] = up?.[(63 * SIDE + i) * STRIDE + W] ?? 0
      floats[waterPtr + 192 + i] = down?.[i * STRIDE + W] ?? 0
    }
  }
  const relief = (light.depth ?? 50) / 50
  if (t.raised || t.oil) prepareEnvironment(light.environment, light.polish)
  // The dial radius is an angle from overhead, in quarter turns.
  const radius = Math.hypot(light.x, light.y)
  const scale = radius ? Math.sin((Math.min(1, radius) * Math.PI) / 2) / radius : 0
  const lx = light.x * scale,
    ly = light.y * scale
  const shadows = relief > 0 && light.shadow > 0 && radius * scale > 0.04
  const saved = shadows && key !== undefined && layer.shadows.get(key)
  const reuse = saved && saved.x === lx && saved.y === ly && saved.depth === relief
  // The widest normal for metal only needs three pixels of the next
  // tile. Gather the full border only when tracing new shadows.
  const raised = relief > 0 && heightField(layer, t, shadows && !reuse ? pad : 3)
  const cast = raised && shadows
  if (cast) {
    // A first dab can touch just a corner of a tile. Trace its entire
    // shadow once so later dabs or spreading water can reuse any part.
    if (reuse) {
      floats.set(saved.mask, shadowPtr)
    } else if (key !== undefined && active && layer.shadows.size < 256) {
      // At most 4 MiB per layer. Standalone renders bypass the cache.
      engine.shadows(lx, ly, relief, 0, 0, SIDE, SIDE, Number(raised === 2))
      layer.shadows.set(key, { x: lx, y: ly, depth: relief, mask: floats.slice(shadowPtr, shadowPtr + N) })
    } else engine.shadows(lx, ly, relief, x0, y0, x1, y1, Number(raised === 2))
  }
  if (key !== undefined && (!active || !cast)) layer.shadows.delete(key)
  engine.shade(
    t.x,
    t.y,
    papers[id].depth,
    lx,
    ly,
    light.reflection / 100,
    light.shadow / 100,
    (t.body ? 2 : t.oil ? 1 : 0) | (t.stain ? 4 : 0),
    t.damp ? 1 : 0,
    raised ? relief : 0,
    layer.width,
    layer.height,
    t.raised ? 1 : 0,
    x0,
    y0,
    x1,
    y1,
    cast ? 1 : 0,
  )
}

export function renderTile(layer: Layer, t: Tile, id: Paper, light: Light, pixels: Uint8ClampedArray) {
  shadeTile(layer, t, id, light, 0, 0, SIDE, SIDE)
  pixels.set(pixelBytes)
}

export function invalidate(layer: Layer, raisedOnly = false) {
  for (const [key, tile] of layer.tiles) {
    if (!raisedOnly || tile.raised || layer.active.has(key)) layer.invalidate(key)
    if (tile.oil) layer.markShadows(key)
  }
}

export function paintChanges(
  layer: Layer,
  ctx: CanvasRenderingContext2D,
  paper: Paper,
  light: Light,
  deadline = Infinity,
  wetness?: CanvasRenderingContext2D,
) {
  if (!layer.changed.size) return
  const img = ctx.createImageData(SIDE, SIDE)
  const paint = (key: number) => {
    const tile =
      layer.tiles.get(key) ?? new Tile((key % layer.cols) * SIDE, Math.floor(key / layer.cols) * SIDE, empty)
    const m = layer.margins[key]
    const x = (m & 15) * 4,
      y = ((m >> 4) & 15) * 4,
      right = SIDE - ((m >> 8) & 15) * 4,
      bottom = SIDE - (m >> 12) * 4
    shadeTile(layer, tile, paper, light, x, y, right, bottom, key)
    img.data.set(pixelBytes)
    if (m) ctx.putImageData(img, tile.x, tile.y, x, y, right - x, bottom - y)
    else ctx.putImageData(img, tile.x, tile.y)
    if (wetness) {
      if (layer.active.has(key) || tile.body) {
        engine.wetness(tile.damp ? 1 : 0, tile.body ? 1 : 0)
        img.data.set(pixelBytes)
        wetness.putImageData(img, tile.x, tile.y)
      } else wetness.clearRect(tile.x, tile.y, SIDE, SIDE)
    }
  }
  for (const [key, edit] of layer.direct)
    if (edit === 'relief' && layer.tiles.get(key)?.oil) layer.markShadows(key)
  for (const key of layer.direct.keys()) {
    if (layer.changed.delete(key)) paint(key)
  }
  layer.direct.clear()
  let batch = 0
  for (const key of layer.changed) {
    if ((batch++ & 7) === 0 && performance.now() >= deadline) break
    paint(key)
    layer.changed.delete(key)
  }
}
