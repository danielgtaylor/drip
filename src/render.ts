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
  if (raised === 1 || (t.oil && !t.body)) layer.thin = true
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

// New relief changes the normals beside it and the shadow it casts, which
// falls away from the lamp. Redraw only that much of the tiles around it.
function relight(layer: Layer, key: number, light: Light, margins: number) {
  if (layer.thin) return layer.markShadows(key)
  const tile = layer.tiles.get(key)!
  // The two halves of the light in shadows() lean slightly to each side.
  const radius = Math.hypot(light.x, light.y) || 1
  const reach = (along: number, across: number) =>
    Math.max(4, Math.min(pad, Math.ceil((pad * (along + 0.093 * Math.abs(across))) / radius)))
  const left = (margins & 15) * 4 - reach(light.x, light.y),
    top = ((margins >> 4) & 15) * 4 - reach(light.y, light.x),
    right = SIDE - ((margins >> 8) & 15) * 4 + reach(-light.x, light.y),
    bottom = SIDE - (margins >> 12) * 4 + reach(-light.y, light.x)
  for (let y = Math.max(0, tile.y + top) & ~63; y < Math.min(layer.height, tile.y + bottom); y += SIDE)
    for (let x = Math.max(0, tile.x + left) & ~63; x < Math.min(layer.width, tile.x + right); x += SIDE) {
      const k = layer.key(x, y), dx = x - tile.x, dy = y - tile.y
      const margin = (distance: number) => Math.max(0, distance) >> 2
      layer.shadows.delete(k)
      layer.invalidate(
        k,
        margin(left - dx) | (margin(top - dy) << 4) |
          (margin(SIDE + dx - right) << 8) | (margin(SIDE + dy - bottom) << 12),
      )
    }
}

export function invalidate(layer: Layer, raisedOnly = false) {
  for (const [key, tile] of layer.tiles) {
    if (!raisedOnly || tile.raised || layer.active.has(key)) layer.invalidate(key)
    if (tile.oil) layer.markShadows(key)
  }
}

// Only visit patterned pixels, after shading. Both repeats divide SIDE.
// Pair a light edge with a dark one so the guide works over ink and bare
// paper. Match wetness.wgsl. Bits 0–2 mark the shape, 3–5 its light half.
const rising = 1, falling = 2, spots = 4
const wetMarks: number[] = []
for (let y = 0; y < SIDE; y++)
  for (let x = 0; x < SIDE; x++) {
    const up = (x + y) & 31, down = (x - y) & 31
    const dx = (x & 15) - 7.5, dy = (y & 15) - 7.5
    const dot = dx * dx + dy * dy < 16
    const mask = (up < 8 ? rising : 0) | (down < 8 ? falling : 0) | (dot ? spots : 0)
    const light = (up < 4 ? rising : 0) | (down < 4 ? falling : 0) | (dot && dy < 0 ? spots : 0)
    if (mask) wetMarks.push(((y * SIDE + x) << 6) | (light << 3) | mask)
  }
function patternWetness(pixels: Uint8ClampedArray, tile: Tile) {
  for (const mark of wetMarks) {
    const i = mark >> 6, at = i * 4
    const alpha = pixels[at + 3]
    if (!alpha) continue
    // wetness() emits full blue for the entire wash gradient, 32 for set oil.
    const pattern = pixels[at + 2] !== 255 ? falling : tile.data[i * STRIDE + W] >= 0.3 ? rising : spots
    if (!(mark & pattern)) continue
    const light = mark & (pattern << 3)
    pixels[at] = light ? 249 : 20
    pixels[at + 1] = light ? 252 : 31
    pixels[at + 2] = light ? 255 : 53
    pixels[at + 3] = Math.min(220, alpha * 2)
  }
}

export function paintChanges(
  layer: Layer,
  ctx: CanvasRenderingContext2D,
  paper: Paper,
  light: Light,
  deadline = Infinity,
  wetness?: CanvasRenderingContext2D,
  unmapped?: Set<number>,
) {
  if (!layer.changed.size && !unmapped?.size) return
  const img = ctx.createImageData(SIDE, SIDE)
  function guide(tile: Tile, key: number) {
    if (!wetness) return
    if (layer.active.has(key) || tile.body) {
      engine.wetness(tile.damp ? 1 : 0, tile.body ? 1 : 0)
      img.data.set(pixelBytes)
      patternWetness(img.data, tile)
      wetness.putImageData(img, tile.x, tile.y)
    } else wetness.clearRect(tile.x, tile.y, SIDE, SIDE)
  }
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
      unmapped?.delete(key)
      guide(tile, key)
    }
  }
  // Relighting widens the margins of its neighbors, so read them all first.
  const edits: [key: number, margins: number][] = []
  for (const [key, edit] of layer.direct)
    if (edit === 'relief' && layer.tiles.get(key)?.oil) edits.push([key, layer.margins[key]])
  for (const [key, margins] of edits) relight(layer, key, light, margins)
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
  // On activation or a layer switch the guide needs only the wetness
  // inputs, without touching the paint canvas, lighting or shadow cache.
  if (wetness && unmapped) for (const key of unmapped) {
    if ((batch++ & 7) === 0 && performance.now() >= deadline) break
    unmapped.delete(key)
    const tile = layer.tiles.get(key)
    if (!tile) continue
    floats.set(tile.data, cellPtr)
    if (tile.damp) floats.set(tile.damp, dampPtr)
    if (tile.body) finishes.set(tile.body)
    guide(tile, key)
  }
}
