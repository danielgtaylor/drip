import type { Layer } from './paint.ts'
import { clamp, index, pools as terrain, type Vec, type Water } from './materials.ts'
import { engine, floats, poolPtr, results } from './kernel.ts'

// An outlet on a wet edge and its advancing contact line. All water and
// pigment remain in the document, including the film between these ends.
export type Run = {
  x: number
  y: number
  vx: number
  vy: number
  originX: number
  originY: number
  sx: number
  sy: number
  nx: number
  ny: number
  span: number
  radius: number
  volume: number
  pinning: number
  steering?: number
  // Immutable pairs of contact positions for each bend in the channel.
  // Older cached runs used indices into the 8 px wetness grid.
  channel?: number[]
  path?: number[]
}
type Candidate = { x: number; y: number; score: number; radius: number; peak: number; clarity: number }

function hasRelief(layer: Layer, x: number, y: number, reach: number) {
  for (let v = Math.max(0, y - reach) & ~63; v <= y + reach; v += 64)
    for (let u = Math.max(0, x - reach) & ~63; u <= x + reach; u += 64) {
      const tile = layer.at(u, v)
      if (tile?.oil || tile?.masked) return 1
    }
  return 0
}

// Trace the actual route, including around oil. At a missing centre pixel
// the stream can still have a wet shoulder. Require a connected film in
// every cross section, even for a cut straddling two 8 px sampling cells.
function connected(layer: Layer, channel: number[]) {
  for (let i = 2; i < channel.length; i += 2) {
    const x = channel[i - 2],
      y = channel[i - 1],
      dx = channel[i] - x,
      dy = channel[i + 1] - y
    const vertical = Math.abs(dy) >= Math.abs(dx)
    const steps = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)))
    for (let k = 1; k <= steps; k++) {
      const u = x + (dx * k) / steps,
        v = y + (dy * k) / steps
      if (layer.waterAt(u, v) >= 0.015) continue
      let open = false
      for (let d = 1; d <= 3; d++) {
        const a = vertical ? d : 0,
          b = vertical ? 0 : d
        if (layer.waterAt(u - a, v - b) >= 0.015 || layer.waterAt(u + a, v + b) >= 0.015) {
          open = true
          break
        }
      }
      if (!open) return false
    }
  }
  return true
}

// Long steps occur only between already wet cells. Visit downstream tiles
// first, in the same order as the in-tile traversal in the kernel.
export function* drain(layer: Layer, slots: Int32Array, tilt: Vec, absorb: number, tooth: number) {
  const g = Math.hypot(tilt.x, tilt.y)
  const { cols, width, height } = layer
  const vertical = Math.abs(tilt.y) >= Math.abs(tilt.x)
  const tx = Math.sign(tilt.x),
    ty = Math.sign(tilt.y)
  // Vary the axial travel distance to avoid imprinting bands.
  const step = (tx && ty) || layer.phase & 1 ? 5 : 4
  const side = step * Math.abs(vertical ? tilt.x / tilt.y : tilt.y / tilt.x)
  const dx = tx * (vertical ? Math.floor(side) : step),
    dy = ty * (vertical ? step : Math.floor(side))
  const pull = (0.73 * (g - 0.12)) / Math.sqrt(absorb * (1 + (side / step) ** 2))
  let batch = 0
  for (let i = 0; i < slots.length; i++) {
    const x = tx > 0 ? cols - 1 - (i % cols) : i % cols
    const row = Math.floor(i / cols)
    const y = ty > 0 ? slots.length / cols - 1 - row : row
    const k = y * cols + x
    if (!(results[k] & 256)) continue
    engine.drain(
      slots[k],
      cols,
      width,
      height,
      x * 64,
      y * 64,
      dx,
      dy,
      vertical ? tx : 0,
      vertical ? 0 : ty,
      side % 1,
      pull,
      tooth,
      hasRelief(layer, x * 64 + 32, y * 64 + 32, 38),
      layer.phase < 2 ? -1 : 1,
    )
    if (++batch % 12 === 0) yield
  }
}

// Integrate the depth and free pigment feeding the contact line. Peaks
// compete for a finite catchment instead of launching isolated drops.
export function runoff(layer: Layer, pools: Float32Array, tilt: Vec, absorb: number, settings: Water) {
  const widthScale = 0.44 + settings.dripSize * 0.0112
  const travel = 0.42 + settings.dripLength * 0.0116
  const g = Math.hypot(tilt.x, tilt.y),
    dx = tilt.x / g,
    dy = tilt.y / g
  const { cols, width, height } = layer
  const at = (x: number, y: number) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return -1
    return ((y >> 6) * cols + (x >> 6)) * 128 + (((y >> 3) & 7) * 8 + ((x >> 3) & 7)) * 2
  }
  const candidates: Candidate[] = []
  if (g > 0.16)
    for (const key of layer.active) {
      const tx = (key % cols) * 64,
        ty = Math.floor(key / cols) * 64
      for (let i = 0; i < 64; i++) {
        const depth = pools[key * 128 + 2 * i] / 64
        if (depth < 0.24) continue
        const x = tx + (i & 7) * 8 + 4,
          y = ty + (i >> 3) * 8 + 4
        const edge = at(x + dx * 9, y + dy * 9)
        if (edge < 0 || pools[edge] > depth * 27 || x >= width || y >= height) continue
        let volume = 0,
          mass = 0,
          peak = 0
        for (let row = 0; row < 8; row++) {
          let feed = 0
          for (let side = -2; side <= 2; side++) {
            const k = at(x - 8 * (row * dx + side * dy), y - 8 * (row * dy - side * dx))
            if (k < 0) continue
            const w = pools[k]
            const factor = 1 - 0.21 * Math.abs(side)
            peak = Math.max(peak, (w * factor) / 64)
            feed += Math.max(0, w - 24) * factor
            mass += pools[k + 1] * factor
          }
          if (feed < 9) break
          volume += feed
        }
        // A nearly clear pass wicks into the sheet. Concentrated paint
        // resists pulling a thread out of the pool until enough water
        // backs up behind the lip. A wetter second pass can still feed it.
        if (volume < 260) continue
        const concentration = mass / volume
        const clarity = 1 - clamp(5 * concentration)
        const resistance = 1 + 9 * clamp((concentration - 0.57) * 3.9)
        const head = (g * Math.max(0, peak - 1.12 - 0.89 * clarity)) / (Math.sqrt(absorb) * resistance)
        const wet = volume + 0.25 * Math.min(mass, volume)
        const score = head * wet * (1 + 0.58 * terrain[index(x, y)])
        if (head < 0.3 || score < 300) continue
        candidates.push({ x, y, peak, score, clarity, radius: clamp(Math.sqrt(wet) * 0.39, 7, 24) })
      }
    }
  candidates.sort((a, b) => b.score - a.score)
  // A dry brush, an eraser or evaporation can sever a bent stream far
  // from either end. Stop drawing from the original pool in that case.
  // The disconnected tail is still real water and can form its own run.
  const runs = layer.runs
    .filter(
      (r) =>
        !r.pinning &&
        !r.path?.some((i) => pools[i] < 0.015) &&
        (!r.channel || connected(layer, r.channel)),
    )
    .map((r) => ({ ...r }))
  const pinned = layer.runs.filter((r) => r.pinning)
  const scale = Math.sqrt(widthScale)
  // Only a local maximum can start a channel. A broad, uniformly wet
  // lip otherwise launches a new drip at each minimum spacing interval.
  const peaks = new Map<number, number>()
  for (const c of candidates) peaks.set(at(c.x, c.y), c.score)
  for (const c of candidates) {
    let span = c.radius
    for (let v = -8; v <= 8 && span; v += 8)
      for (let u = -8; u <= 8; u += 8)
        if ((peaks.get(at(c.x + u, c.y + v)) ?? 0) > c.score) span = 0
    if (!span) continue
    // A larger outlet draws from a wider strip of the lip. Give a nearby
    // pressure peak only the remaining width. Its smaller supply takes
    // longer to overcome pinning and sustains a shorter, thinner stream.
    for (const p of runs) {
      const u = c.x - p.sx,
        v = c.y - p.sy
      const along = u * p.nx + v * p.ny,
        across = Math.abs(u * p.ny - v * p.nx)
      if (along > -28 && along < Math.max(38, (p.x - p.sx) * p.nx + (p.y - p.sy) * p.ny + 21))
        span = Math.min(span, (across / scale - p.span * 1.35 - 8) * 0.55)
      if (Math.abs(p.x - c.x) < 28 && Math.hypot(p.x - c.x, p.y - c.y) < 28) span = 0
      if (span < 7) break
    }
    if (span < Math.max(7, c.radius * 0.45)) continue
    const available = c.score * (span / c.radius) ** 2
    const idx = pinned.findIndex((p) => Math.hypot(p.x - c.x, p.y - c.y) < Math.max(p.span, c.radius) + 13)
    if (idx < 0 && available < 500) continue
    const prev = idx < 0 ? undefined : pinned.splice(idx, 1)[0]
    // Menisci break at different times as the lip wets individual fibers.
    const resistance = clamp(1 + c.clarity * 0.7 + terrain[index(c.x + 11, c.y - 7)] * 0.81, 0.8, 1.9)
    const pinning = Math.max(0, (prev?.pinning ?? resistance) - clamp(Math.sqrt(available) * 0.0037, 0.072, 0.38))
    runs.push({
      x: c.x,
      y: c.y,
      sx: c.x,
      sy: c.y,
      nx: dx,
      ny: dy,
      originX: c.x,
      originY: c.y,
      vx: 0,
      vy: 0,
      span,
      radius: span * 0.44,
      volume: (c.peak * 9 * span) / c.radius,
      pinning,
    })
  }
  return runs.filter((p) => {
    if (p.pinning > 0) return true
    const r = p.span
    // Keep the inlet attached to the lip as it creeps down the paper.
    const ahead = at(p.sx + 8 * p.nx, p.sy + 8 * p.ny)
    const mouth = at(p.sx, p.sy)
    if (ahead >= 0 && pools[ahead] > 48 && pools[ahead] > pools[mouth] * 0.58) {
      p.sx += p.nx * 0.44
      p.sy += p.ny * 0.44
    }
    // The supply through the throat sets most of the speed. Local paper
    // relief deflects small beads more readily than a heavy stream.
    const drag =
      0.95 +
      0.29 * terrain[index(p.originX - 5 * p.ny, p.originY + 5 * p.nx)] +
      0.28 * terrain[index(p.x, p.y)]
    const speed = Math.min(
      19,
      (g * clamp(0.48 + 0.4 * p.volume ** 0.59, 1, 12) * drag * travel) / Math.sqrt(absorb),
    )
    // Sample both shoulders a radius ahead. A pre-wet channel is easier
    // to follow. Sideways momentum fades as the bead gains volume.
    const reach = Math.max(4, p.radius)
    const aheadX = p.x + dx * reach, aheadY = p.y + dy * reach
    const shoulder = (d: number) => {
      const x = aheadX - dy * d, y = aheadY + dx * d
      return clamp(layer.waterAt(x, y)) * 0.68 - terrain[index(x, y)] * 0.77
    }
    const slope = shoulder(reach) - shoulder(-reach)
    const bias = terrain[index(aheadX * 0.35, aheadY * 0.35)]
    const adhesion = (1 - 0.76 * clamp(layer.oilAt(aheadX, aheadY) * 3)) * (1.22 - g * 0.65)
    const drive = clamp(adhesion * (slope + 0.64 * bias) / (1 + p.volume / 80), -0.53, 0.53)
    const drift = (p.steering = (p.steering ?? 0) * 0.68 + drive * 0.32)
    p.vx += ((dx - drift * dy) * speed - p.vx) * 0.46
    p.vy += ((dy + drift * dx) * speed - p.vy) * 0.46
    const x = clamp(p.x + p.vx, 0, width - 0.01),
      y = clamp(p.y + p.vy, 0, height - 0.01)
    const rate = clamp((0.023 + 0.017 * g) * clamp(Math.hypot(p.vx, p.vy) / 3, 0.45, 1), 0.015, 0.15)
    const radius = engine.stream(
      cols,
      width,
      height,
      p.sx,
      p.sy,
      r,
      p.nx,
      p.ny,
      p.x,
      p.y,
      x - p.x,
      y - p.y,
      p.radius,
      rate,
      absorb,
      dx,
      dy,
      p.volume,
      hasRelief(layer, p.x, p.y, 56),
      widthScale,
    )
    if (!radius) return false
    p.vx = floats[poolPtr + 1]
    p.vy = floats[poolPtr + 2]
    // Checkpoints and in-flight ticks can still reference the old path.
    p.channel = (p.channel ?? [p.x, p.y]).concat(p.x + p.vx, p.y + p.vy)
    p.x += p.vx
    p.y += p.vy
    p.radius = radius
    p.volume = floats[poolPtr]
    return p.volume > 3 && p.x >= 1 && p.y >= 1 && p.x < width - 1 && p.y < height - 1
  })
}
