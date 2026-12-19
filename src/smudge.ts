import { BOUND, Layer, M, METAL, OIL, W, offset, Tile } from './paint.ts'
import { setHeight, bury, fixedHeight, groundIndex, movable, SET, uncover } from './oil.ts'
import { clamp, index, pools, fibers, type Point, type Shape } from './materials.ts'

// The stepped Ripple effect uses the old stamp motion. Loosen only
// the unset paint beneath it and conserve the stored pigment.
function loosen(tile: Tile, i: number) {
  const g = tile.ground,
    k = groundIndex(i)
  if (!g?.[k] || fixedHeight(tile, i) || !tile.oil) return
  const blend = clamp(g[k] / Math.max(0.00001, tile.data[i + OIL]))
  for (let c = 0; c < 4; c++) {
    const j = (i >> 1) + c
    tile.oil[j] += (g[k + 1 + c] - tile.oil[j]) * blend
  }
  g[k] = g[k + 5] = 0
}

// Move material along the drag. Visit the leading edge first so a pixel
// received by a bristle cannot be picked up twice in the same dab.
export function smudge(
  layer: Layer,
  point: Point,
  previous: Point,
  radius: number,
  strength: number,
  shape: Shape,
  hairs: Float32Array,
  filmOnly = false,
  ripple = false,
  oilOnly = false,
) {
  const dx = point.x - previous.x,
    dy = point.y - previous.y,
    length = Math.hypot(dx, dy)
  const sx = Math.round(dx),
    sy = Math.round(dy)
  if ((!sx && !sy) || !strength) return
  const ux = dx / length,
    uy = dy / length
  const extent = radius * (shape === 'fan' ? 1.48 : 1.16)
  const x0 = Math.max(0, -sx, Math.floor(previous.x - extent))
  const x1 = Math.min(layer.width, layer.width - sx, Math.ceil(previous.x + extent))
  const y0 = Math.max(0, -sy, Math.floor(previous.y - extent))
  const y1 = Math.min(layer.height, layer.height - sy, Math.ceil(previous.y + extent))
  const tiles = new Map<number, Tile>()
  // Neighbouring pixels share tiles, so remember the last of each lookup.
  // The first edit of a tile can replace it (a preview's copy) or create it.
  let readKey = -1,
    read: Tile | undefined,
    fromKey = -1,
    fromTile: Tile | undefined,
    toKey = -1,
    toTile: Tile | undefined
  function edit(key: number) {
    let t = tiles.get(key)
    if (!t) {
      t = layer.touch(key, filmOnly ? 'film' : 'relief')
      tiles.set(key, t)
      if (key === readKey) read = t
    }
    return t
  }
  let lastWake = -1
  let movedOil = false
  const flat = shape === 'flat' || shape === 'knife'
  const coarse = shape === 'dry' || shape === 'fan'
  for (let b = y0; b < y1; b++) {
    const y = sy > 0 ? y1 - 1 - (b - y0) : b
    for (let a = x0; a < x1; a++) {
      const x = sx > 0 ? x1 - 1 - (a - x0) : a
      const rx = (x + 0.5 - previous.x) / radius,
        ry = (y + 0.5 - previous.y) / radius
      const cross = ry * ux - rx * uy,
        along = rx * ux + ry * uy
      const d = flat
        ? Math.max(cross * cross, along * along * 3)
        : shape === 'fan'
          ? cross * cross * 0.72 + (along + cross * cross * 0.36) ** 2 * 6.5
          : cross * cross + along * along * (shape === 'filbert' ? 3.2 : shape === 'dry' ? 2 : 1)
      if (d >= 1) continue
      const src = layer.key(x, y)
      if (src !== readKey) {
        readKey = src
        read = layer.tiles.get(src)
      }
      let source = read
      if (!source) continue
      const i = offset(x, y)
      if (ripple && source.ground?.[groundIndex(i)]) {
        source = edit(src)
        loosen(source, i)
      }
      const h = filmOnly ? 0 : movable(source, i)
      if (h <= 0 && (oilOnly || (source.data[i + M] <= 0 && source.data[i + W] <= 0))) continue
      const hair = hairs[Math.floor((cross * (shape === 'fan' ? 0.84 : 1) + 1) * Math.min(250, radius))]
      const contact = shape === 'knife' ? 1 : coarse ? clamp((hair - 0.22) * 1.7) : 0.85 + hair * 0.15
      const amount =
        clamp((1 - d) * 1.8) * contact * strength * point.pressure * (shape === 'knife' ? 0.42 : 1)
      if (amount <= 0) continue
      const dest = layer.key(x + sx, y + sy),
        j = offset(x + sx, y + sy)
      if (src !== fromKey) {
        fromKey = src
        fromTile = edit(src)
      }
      if (dest !== toKey) {
        toKey = dest
        toTile = edit(dest)
      }
      const from = fromTile!.data
      const target = toTile!,
        to = target.data
      if (h > 0 && source.oil) {
        movedOil = true
        target.oil ??= new Float32Array(64 * 64 * 4)
        if (ripple) loosen(target, j)
        const old = movable(target, j),
          take = h * amount
        if ((target.body?.[j >> 3] ?? 0) & SET) bury(target, j, to[j + OIL])
        if (source.body || target.body) {
          target.body ??= new Uint16Array(4096)
          const incoming = source.body?.[i >> 3] ?? 0
          const before = target.body[j >> 3]
          const rough = Math.round(((before >> 8) * old + (incoming >> 8) * take) / (old + take))
          const stiff = Math.round(((before & 127) * old + (incoming & 127) * take) / (old + take))
          target.body[j >> 3] = stiff | (rough << 8)
        }
        const fraction = take / (old + take)
        for (let k = 0; k < 4; k++) {
          const v = (j >> 1) + k
          target.oil[v] += (source.oil[(i >> 1) + k] - target.oil[v]) * fraction
        }
        if (take >= h) uncover(fromTile!, i)
        else setHeight(fromTile!, i, from[i + OIL] - take, true)
        setHeight(target, j, to[j + OIL] + take, true)
        target.raised = true
      }
      // Thinning or removing the oil above can return a buried stain to this
      // cell. Measure the film as it is now, after the height change.
      const mass = oilOnly ? 0 : from[i + M],
        w = oilOnly ? 0 : from[i + W]
      if ((mass > 0 || w > 0) && from[i + BOUND] >= 0 && to[j + BOUND] >= 0) {
        // Even a dry tool will scuff a little stain. Saturated paper and
        // freshly applied pigment are much more mobile.
        const bound = from[i + BOUND],
          loose = mass - bound
        const lifted = bound * amount * (0.085 + 0.63 * clamp(w * 2))
        const fraction = mass > 0 ? (loose * amount + lifted) / mass : 0
        from[i + BOUND] -= lifted
        to[j + BOUND] += lifted
        for (let k = M; k <= METAL; k++) {
          const moved = from[i + k] * fraction
          from[i + k] -= moved
          to[j + k] += moved
        }
        if (to[j + METAL]) target.raised = true
        if (w > 0) {
          from[i + W] -= w * amount
          to[j + W] += w * amount
          if (dest !== lastWake) {
            layer.wake(dest, target)
            lastWake = dest
          }
        }
      }
    }
  }
  if (shape === 'knife' && movedOil)
    plane(layer, edit, x0, y0, x1, y1, point, ux, uy, radius, clamp(strength * point.pressure, 0, 0.97))
}

// A clean knife redistributes the existing paint across its trailing edge.
// Budget the high spots in each transverse strip, then fill the low spots
// with exactly that height and its associated pigment. Some of the excess
// is pushed out to the raised lip, even when the drag crosses tile seams.
function plane(
  layer: Layer,
  edit: (key: number) => Tile,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  point: Point,
  ux: number,
  uy: number,
  r: number,
  strength: number,
) {
  const margin = Math.ceil(r * 0.58) + 1
  const n = margin * 2 + 1
  const volume = new Float64Array(n),
    area = new Float64Array(n)
  const pool = new Float64Array(n * 5),
    gaps = new Float64Array(n)
  // One narrow band behind the blade, binned by distance along the stroke.
  const pitch = x1 - x0
  const weights = new Float32Array(pitch * (y1 - y0))
  const lines = new Uint16Array(weights.length)
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - point.x,
        dy = y + 0.5 - point.y
      const along = dx * ux + dy * uy,
        cross = (dy * ux - dx * uy) / r
      if (Math.abs(cross) > 1.05 || along > 0.14 * r || along < -0.57 * r) continue
      const t0 = layer.at(x, y)
      const h = t0 ? movable(t0, offset(x, y)) : 0
      const t = index(x, y)
      const side = Math.abs(cross) + 0.042 * pools[t] + 0.016 * fibers[t]
      // A knife skims past bare paper. Keep broken slivers of unpainted
      // tooth where the blade has only picked up a trace of oil.
      if (side >= 1 || !h) continue
      const line = margin + Math.round(along)
      const j = (y - y0) * pitch + x - x0
      lines[j] = line
      weights[j] =
        clamp(h * 3) *
        clamp((1 - side) * 23) *
        (1 + 0.035 * pools[t] + 0.43 * clamp(1 - Math.abs(side - 0.91) * 13))
      volume[line] += h
      area[line] += weights[j]
    }
  for (let j = 0; j < weights.length; j++) {
    if (!weights[j]) continue
    const line = lines[j],
      x = x0 + (j % pitch),
      y = y0 + Math.floor(j / pitch)
    const target = (volume[line] * weights[j]) / area[line]
    const i = offset(x, y)
    const h = movable(layer.at(x, y)!, i)
    const moved = (h - target) * strength
    if (moved <= 0) {
      weights[j] = -moved
      gaps[line] += weights[j]
      continue
    }
    weights[j] = 0
    const tile = edit(layer.key(x, y))
    setHeight(tile, i, tile.data[i + OIL] - moved, true)
    const k = line * 5
    pool[k] += moved
    for (let c = 0; c < 4; c++) pool[k + 1 + c] += moved * tile.oil![(i >> 1) + c]
  }
  for (let j = 0; j < weights.length; j++) {
    if (!weights[j]) continue
    const line = lines[j],
      k = line * 5
    if (!pool[k]) continue
    const x = x0 + (j % pitch),
      y = y0 + Math.floor(j / pitch)
    const i = offset(x, y)
    const added = (weights[j] * pool[k]) / gaps[line]
    const tile = edit(layer.key(x, y))
    const volume = movable(tile, i) + added
    setHeight(tile, i, tile.data[i + OIL] + added, true)
    for (let c = 0; c < 4; c++) {
      const v = (i >> 1) + c
      tile.oil![v] += ((pool[k + 1 + c] / pool[k] - tile.oil![v]) * added) / volume
    }
  }
}
