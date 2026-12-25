import { engine, floats } from './kernel.ts'
import { Layer } from './paint.ts'
import { fibers, type Brush, type Point } from './materials.ts'
import { setHeight } from './oil.ts'
import { commitOil, oilScratch, readOil, returnFilm } from './oil-tip.ts'

// Keep the contacts in the kernel from collection through redistribution.
// Only their ranges need to cross the boundary for each tile.
const bins = 224
const emptyHairs = 2 // EMPTY_HAIRS in engine/drag.h
const stride = engine.dragStride()
let fibersReady = false

// Use identical pressure, lane geometry and edge clipping on both backends.
export function dragGeometry(
  layer: Layer, point: Point, previous: Point, radius: number, strength: number,
  brush: Brush, distance: number, fresh: boolean, bristles: boolean,
) {
  const dx = point.x - previous.x,
    dy = point.y - previous.y
  const len = Math.hypot(dx, dy)
  if (len < 0.001 || strength <= 0) return
  const ux = dx / len,
    uy = dy / len
  const lead = fresh ? radius * 0.045 : 0
  const x = (point.x + previous.x) * 0.5 + ux * lead,
    y = (point.y + previous.y) * 0.5 + uy * lead
  const shape = brush.shape
  const smooth = !fresh && (brush.smear === 'smooth' || brush.medium !== 'oil')
  const sparse = !smooth && (shape === 'fan' || shape === 'dry')
  const bundled = bristles && shape === 'round'
  const spread = shape === 'fan' ? 1.32 : 1
  const half = radius * spread
  const reach = shape === 'round' || shape === 'wash' ? 1 : shape === 'filbert' ? 0.79 : 0.66
  const depth = Math.max(1.6, radius * (bundled ? 0.43 : fresh ? 0.51 : reach))
  const span = (a: number, b: number) => Math.ceil(Math.abs(a) * depth + Math.abs(b) * half + 1)
  const x0 = Math.max(0, Math.floor(x) - span(ux, uy)),
    x1 = Math.min(layer.width, Math.ceil(x) + span(ux, uy))
  const y0 = Math.max(0, Math.floor(y) - span(uy, ux)),
    y1 = Math.min(layer.height, Math.ceil(y) + span(uy, ux))
  if (x0 >= x1 || y0 >= y1) return
  const laneCount = Math.min(
    bins - 2,
    Math.max(2, Math.round((half * 2) / (smooth ? Math.max(5, radius * 0.41) : sparse ? 3.8 : 2.65))),
  )
  const force = Math.min(1.1, (strength * point.pressure * len * (bundled ? 6.6 : 4.6)) / depth)
  // Keep the centre hairs under the pen as the outside hairs lift.
  const free = !fresh && !smooth
  const full = brush.size * spread * 0.5
  const curl = Math.sin(distance * 0.032) * 0.62 + (free ? (full - half) * 0.68 : 0)
  const relief = smooth ? 0 : (sparse ? 1.34 : bundled ? 0.25 : 0.76) + (brush.texture ?? 24) * 0.004
  const round = shape === 'round' || shape === 'wash' ? 0.94 : shape === 'filbert' ? 0.62 : 0.16
  return { x, y, ux, uy, half, depth, round, force, curl, relief, laneCount, smooth, free, x0, y0, x1, y1 }
}

export class OilDrag {
  private spans: number[] = []

  // Returns whether the aqueous film also needs a pass.
  drag(
    layer: Layer,
    point: Point,
    previous: Point,
    radius: number,
    strength: number,
    brush: Brush,
    hairs: Float32Array,
    distance: number,
    fresh?: Map<number, Float32Array>,
    bare?: Set<number>,
    bristles?: Float32Array,
  ) {
    const geometry = dragGeometry(layer, point, previous, radius, strength, brush, distance, !!fresh, !!bristles)
    if (!geometry) return false
    const { x, y, ux, uy, half, depth, round, force, curl, relief, laneCount, smooth, free, x0, y0, x1, y1 } = geometry
    let oil = false
    for (let ty = y0 & ~63; ty < y1 && !oil; ty += 64)
      for (let tx = x0 & ~63; tx < x1; tx += 64)
        if (layer.at(tx, ty)?.oil && !bare?.has(layer.key(tx, ty))) {
          oil = true
          break
        }
    if (!oil) return !fresh
    const a = oilScratch((x1 - x0) * (y1 - y0) * stride)
    let cursor = a.contacts
    if (!fibersReady) {
      floats.set(fibers, engine.fiberBuffer() / 4)
      fibersReady = true
    }
    a.hairs.set(hairs)
    if (bristles) a.tip.set(bristles)
    engine.startDrag(
      x, y, ux, uy, half, depth, round, force, curl, relief, point.pressure, laneCount, +smooth,
      free ? emptyHairs : +!!bristles,
    )
    const { spans } = this
    spans.length = 0
    for (let ty = y0 & ~63; ty < y1; ty += 64) {
      const lo = Math.max(0, y0 - ty) * 64, hi = Math.min(64, y1 - ty) * 64
      for (let tx = x0 & ~63; tx < x1; tx += 64) {
        const key = layer.key(tx, ty)
        const tile = layer.tiles.get(key), original = fresh?.get(key)
        const slot = readOil(a, layer, key, original, lo, hi)
        const count = engine.gatherOil(
          slot.ptr, tx, ty, Math.max(tx, x0), Math.max(ty, y0), Math.min(x1, tx + 64), Math.min(y1, ty + 64),
          +!!tile?.ground, +!!original, cursor,
        )
        if (!count) continue
        spans.push(key, count, lo, hi, cursor)
        cursor += count * stride
      }
    }
    const state = engine.dragState()
    const wet = !!(state & 1)
    if (!(state & 2)) return wet
    // Only a dry ridge high enough to divide a tuft needs a second
    // collection pass. Both sides use the exact same stored contacts.
    for (let split = state & 4; ; split = 0) {
      if (!split) engine.mixOil()
      for (let j = 0; j < spans.length; j += 5) {
        const key = spans[j], count = spans[j + 1], lo = spans[j + 2], hi = spans[j + 3]
        const prev = layer.tiles.get(key), original = fresh?.get(key)
        const slot = readOil(a, layer, key, original, lo, hi)
        const contacts = spans[j + 4]
        if (split) {
          engine.splitOil(slot.ptr, contacts, count)
          continue
        }
        const hit = engine.returnOil(
          slot.ptr, contacts, count, +!!prev?.ground, +!!original, +!!(prev?.stain || prev?.intercoat),
        )
        if (!hit) continue
        const tile = layer.sculpt(key, x0, y0, x1, y1)
        bare?.delete(key)
        commitOil(slot, tile, hit, true, lo, hi)
        for (let k = 0; k < (hit >> 2) * 4; k += 4)
          setHeight(tile, a.film[k] * 8, a.film[k + 1], true)
        if (hit >> 2) returnFilm(slot, tile, lo, hi)
      }
      if (!split) break
    }
    return wet
  }
}
