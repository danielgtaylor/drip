import { defaultWater, density, papers, index } from './materials.ts'
import {
  prepare,
  address,
  floats,
  wells,
  engine,
  stride,
  windPtr,
  poolPtr,
  pointers,
  results,
  blockBytes,
} from './kernel.ts'
import { drain, runoff, type Run } from './runoff.ts'
export type { Run } from './runoff.ts'
import type { Paper, Vec } from './materials.ts'

// Run the longer exchange on each axis even when a tilt carries the film.
// The short sweeps fade out as downhill transport takes over.
export function dispersion(spread: number, gravity: number, phase: number) {
  return 0.156 * spread * (phase < 2 ? Math.max(0, 1 - 2.9 * gravity) : 1)
}

export const SIDE = 64
export const N = SIDE * SIDE
// Densities and metal are stored as extensive quantities. Bound is the
// portion trapped in the fibers. Oil is an immobile surface height.
// A negative bound marks a sealed, locally dry cell. The original mass,
// colour and finish stay in place until the resist is peeled. This travels
// in the existing lossless film and checkpoint channels on both backends.
export const MASK = -1
export const W = 0,
  M = 1,
  R = 2,
  G = 3,
  B = 4,
  METAL = 5,
  BOUND = 6,
  OIL = 7,
  STRIDE = 8
export const offset = (x: number, y: number) => ((y & 63) * SIDE + (x & 63)) * STRIDE

// As in the fluid kernel, count complete groups of four untouched
// pixels on each side. Leave a one-pixel rim for the wet film normal.
export function filmMargins(left: number, top: number, right: number, bottom: number) {
  const margin = (distance: number) => Math.max(0, distance - 1) >> 2
  return margin(left) | (margin(top) << 4) | (margin(SIDE - right) << 8) | (margin(SIDE - bottom) << 12)
}

export class Tile {
  x: number
  y: number
  masked = false
  data: Float32Array
  // Oil chroma and metal are isolated from the aqueous film above it.
  oil?: Float32Array
  // One retained coat per covered pixel. Its height is already included
  // in OIL, so the fluid and shadow solvers see exactly the same surface.
  ground?: Float32Array
  // The paper stain under opaque oil, separate from the wash above it.
  // Five channels per pixel, allocated only where the media overlap.
  stain?: Float32Array
  // Dried pigment caught between the retained oil coat and a fresh one.
  intercoat?: Float32Array
  body?: Uint16Array
  damp?: Float32Array
  traps?: Uint8Array
  edges = 15
  wind?: Float32Array
  raised = false
  revision = 0

  constructor(x: number, y: number, data?: Float32Array) {
    this.x = x
    this.y = y
    this.data = data ?? new Float32Array(N * STRIDE)
  }

  get bytes() {
    return (
      this.data.byteLength +
      (this.oil?.byteLength ?? 0) +
      (this.ground?.byteLength ?? 0) +
      (this.stain?.byteLength ?? 0) +
      (this.intercoat?.byteLength ?? 0) +
      (this.body?.byteLength ?? 0) +
      (this.traps?.byteLength ?? 0) +
      (this.damp?.byteLength ?? 0) +
      (this.wind?.byteLength ?? 0)
    )
  }

  clone() {
    const tile = new Tile(this.x, this.y)
    // A preview's first film edit must advance past the version that
    // an earlier oil contact in the same input sample may have cached.
    tile.revision = this.revision
    tile.masked = this.masked
    tile.data.set(this.data)
    tile.wind = this.wind?.slice()
    tile.oil = this.oil?.slice()
    tile.ground = this.ground?.slice()
    tile.stain = this.stain?.slice()
    tile.intercoat = this.intercoat?.slice()
    tile.body = this.body?.slice()
    tile.damp = this.damp?.slice()
    tile.traps = this.traps?.slice()
    tile.edges = this.edges
    tile.raised = this.raised
    return tile
  }
}

export class Layer {
  width: number
  height: number
  cols: number
  tiles = new Map<number, Tile>()
  changed = new Set<number>()
  // Packed unchanged margins around all pending film edits.
  margins: Uint16Array
  // Render edits under the pen ahead of background flow.
  direct = new Map<number, 'film' | 'relief'>()
  // While water moves, the oil underneath it can cast the same shadow
  // for hundreds of frames. Shadow masks are immutable and never part of undo.
  shadows = new Map<number, { x: number; y: number; depth: number; mask: Float32Array }>()
  // Oil from the first brushes has no body. Set once any has been lit: a
  // body added later changes the light on its whole tile and those around it.
  thin = false
  active = new Set<number>()
  runs: Run[] = []
  phase = 0
  private slots: Int32Array
  private pools?: Float32Array
  private source?: Layer
  before?: (key: number, tile: Tile | undefined) => void

  constructor(width: number, height: number) {
    this.width = width
    this.height = height
    this.cols = Math.ceil(width / SIDE)
    this.slots = new Int32Array(this.cols * Math.ceil(height / SIDE))
    this.margins = new Uint16Array(this.slots.length)
  }

  key(x: number, y: number) {
    return (y >> 6) * this.cols + (x >> 6)
  }
  at(x: number, y: number) {
    return x < 0 || y < 0 || x >= this.width || y >= this.height ? undefined : this.tiles.get(this.key(x, y))
  }
  oilAt(x: number, y: number) {
    return this.at(x, y)?.data[offset(x, y) + OIL] ?? 0
  }
  waterAt(x: number, y: number) {
    return this.at(x, y)?.data[offset(x, y) + W] ?? 0
  }

  // A temporary stroke preview shares unchanged tiles. The live solver
  // continues to read the underlying layer while the pen moves.
  preview() {
    const copy = new Layer(this.width, this.height)
    copy.tiles = new Map(this.tiles)
    copy.active = new Set(this.active)
    copy.shadows = new Map(this.shadows)
    copy.thin = this.thin
    copy.source = this
    return copy
  }

  invalidate(key: number, margins = 0) {
    // Several dabs or ticks can land before a frame. Taking the smaller
    // margin on each side gives the union. Full redraws always win.
    if (margins && this.changed.has(key)) {
      const prev = this.margins[key]
      margins =
        Math.min(prev & 15, margins & 15) |
        Math.min(prev & 0xf0, margins & 0xf0) |
        Math.min(prev & 0xf00, margins & 0xf00) |
        Math.min(prev & 0xf000, margins & 0xf000)
    }
    this.margins[key] = margins
    this.changed.add(key)
  }

  touch(key: number, edit: 'relief' | 'film' | 'indirect' = 'relief', margins = 0) {
    let tile = this.tiles.get(key)
    this.before?.(key, tile)
    if (tile && tile === this.source?.tiles.get(key)) {
      tile = tile.clone()
      this.tiles.set(key, tile)
    }
    if (!tile) {
      tile = new Tile((key % this.cols) * SIDE, Math.floor(key / this.cols) * SIDE)
      this.tiles.set(key, tile)
    }
    tile.revision++
    this.invalidate(key, margins)
    if (edit === 'relief' || (edit === 'film' && !this.direct.has(key))) this.direct.set(key, edit)
    return tile
  }

  // Touch a tile to change its relief inside one part of the painting, so
  // that only the paint around it needs new light.
  sculpt(key: number, left: number, top: number, right: number, bottom: number) {
    const x = (key % this.cols) * SIDE,
      y = Math.floor(key / this.cols) * SIDE
    return this.touch(key, 'relief', filmMargins(left - x, top - y, right - x, bottom - y))
  }

  // A cast shadow can reach bare paper outside the sparse paint map.
  markShadows(key: number) {
    const x = key % this.cols
    for (let row = key - this.cols; row <= key + this.cols; row += this.cols) {
      if (row < 0 || row >= this.slots.length) continue
      const first = x > 0 ? row - 1 : row
      const last = x + 1 < this.cols ? row + 1 : row
      for (let k = first; k <= last; k++) {
        this.shadows.delete(k)
        this.invalidate(k)
      }
    }
  }

  // Decode a scanned wash as dry, liftable pigment.
  importWash(pixels: Uint8ClampedArray) {
    for (let y = 0; y < this.height; y += SIDE)
      for (let x = 0; x < this.width; x += SIDE) {
        const endX = Math.min(this.width, x + SIDE),
          endY = Math.min(this.height, y + SIDE)
        let tile: Tile | undefined
        for (let v = y; v < endY; v++)
          for (let u = x; u < endX; u++) {
            const p = (v * this.width + u) * 4
            const r = pixels[p],
              g = pixels[p + 1],
              b = pixels[p + 2]
            if (Math.min(r, g, b) > 251 || !pixels[p + 3]) continue
            tile ??= this.touch(this.key(x, y), 'film')
            const f = tile.data,
              i = offset(u, v)
            f[i + M] = f[i + BOUND] = Math.min(1, (255 - Math.min(r, g, b)) / 185)
            f[i + R] = density[r]
            f[i + G] = density[g]
            f[i + B] = density[b]
          }
      }
  }

  // The dryer skips long evaporation times. On oil, collapse the last
  // mobile film into nearby low spots before fixing the pigment there.
  // Use the same relief and surface wells as the moving film.
  setStain(tile: Tile, i: number, strength: number) {
    const a = tile.data
    const loose = (a[i + M] - a[i + BOUND]) * strength
    let retained = loose
    if (a[i + OIL] > 0.025 && a[i + W] > 0 && loose > 0.00001) {
      const x = tile.x + ((i >> 3) & 63),
        y = tile.y + (i >> 9)
      const site = index(x, y),
        oil = a[i + OIL],
        height = wells[site] + oil
      let min = height,
        dx = x,
        dy = y,
        left = oil,
        right = oil,
        up = oil,
        down = oil
      for (let v = y - 1; v <= y + 1; v++)
        for (let u = x - 1; u <= x + 1; u++) {
          if (u < 0 || v < 0 || u >= this.width || v >= this.height) continue
          const neighbor = this.at(u, v)?.data
          if (neighbor && neighbor[offset(u, v) + BOUND] < 0) continue
          const h = neighbor?.[offset(u, v) + OIL] ?? 0
          if (v === y) {
            if (u < x) left = h
            if (u > x) right = h
          } else if (u === x) {
            if (v < y) up = h
            else down = h
          }
          if (h < 0.025) continue
          const z = wells[index(u, v)] + h
          if (z < min) {
            min = z
            dx = u
            dy = v
          }
        }
      if (min < height) {
        const j = offset(dx, dy),
          key = this.key(dx, dy)
        const other = (this.tiles.get(key) === tile ? tile : this.touch(key, 'indirect')).data
        // Both directions can pin pigment during a full drying cycle.
        const pinned = Math.max(
          engine.pinOil(left, oil, right, a[i + M], a[i + W], site),
          engine.pinOil(up, oil, down, a[i + M], a[i + W], site),
        )
        const mobile = Math.min(loose, Math.max(0, a[i + M] - pinned))
        const amount = mobile * Math.min(0.977, (height - min) * 4.3)
        const fraction = amount / a[i + M]
        for (let k = M; k <= METAL; k++) {
          const part = a[i + k] * fraction
          a[i + k] -= part
          other[j + k] += part
        }
        other[j + BOUND] = Math.min(other[j + M], other[j + BOUND] + amount)
        retained -= amount
      }
    }
    a[i + BOUND] = Math.min(a[i + M], a[i + BOUND] + retained)
    a[i + W] *= 1 - strength
    if (tile.damp) tile.damp[i >> 3] *= 1 - strength
  }

  get masked() {
    for (const t of this.tiles.values()) if (t.masked) return true
    return false
  }

  peel() {
    for (const [key, t] of this.tiles) {
      if (!t.masked) continue
      const tile = this.touch(key, 'film')
      const a = tile.data
      for (let i = 0; i < a.length; i += STRIDE)
        if (a[i + BOUND] < 0) a[i + BOUND] = a[i + M]
      tile.masked = false
    }
  }

  dry() {
    for (const key of this.active) {
      const t = this.touch(key, 'indirect'),
        a = t.data
      for (let i = 0; i < a.length; i += STRIDE) {
        if (a[i + BOUND] < 0) continue
        if (a[i + OIL] > 0.025 && a[i + W] > 0) this.setStain(t, i, 1)
        a[i + W] = 0
        a[i + BOUND] = a[i + M]
      }
      t.wind = t.damp = undefined
    }
    this.active.clear()
    this.runs = []
  }

  wake(key: number, tile: Tile) {
    tile.edges = 15
    this.active.add(key)
  }

  step(id: Paper, tilt: Vec, water = defaultWater) {
    if (!this.active.size) return
    const tick = transport([this], id, tilt, water)
    while (!tick.next().done) {
      /* replay and tests run synchronously */
    }
  }

  // All writes land in scratch until every sheet has finished. A pen event
  // can abandon a partially computed tick without rolling back the document.
  *stage(id: Paper, tilt: Vec, first: number, water = defaultWater) {
    const { absorb, spread, tooth } = papers[id]
    const slots = this.slots
    // Only the two neighbors on this sweep's axis can exchange liquid
    // with a wet tile. A moving drop also needs a wider dry landing area
    // for its footprint and ridge probes, without a full fluid solve.
    const sweep = new Uint8Array(slots.length)
    const axisEdges = this.phase & 1 ? 2 | 8 : 1 | 4
    for (const key of this.active) {
      const edges = this.tiles.get(key)!.edges & axisEdges
      sweep[key] = 1
      if (edges & 1 && key % this.cols) sweep[key - 1] = 1
      if (edges & 2 && key >= this.cols) sweep[key - this.cols] = 1
      if (edges & 4 && key % this.cols !== this.cols - 1) sweep[key + 1] = 1
      if (edges & 8 && key + this.cols < slots.length) sweep[key + this.cols] = 1
    }
    slots.set(sweep)
    for (const { x, y, radius } of this.runs) {
      const pad = Math.max(radius, 24) + 28
      for (let b = Math.max(0, y - pad) & ~63; b <= Math.min(this.height - 1, y + pad); b += 64)
        for (let a = Math.max(0, x - pad) & ~63; a <= Math.min(this.width - 1, x + pad); a += 64)
          slots[this.key(a, b)] = 1
    }
    let count = first
    for (let k = 0; k < slots.length; k++) if (slots[k]) slots[k] = address(count++)
    prepare(id, count)
    let batch = 0
    const winds = new Map<number, Float32Array>()
    pointers.set(slots)
    results.fill(0, 0, slots.length)
    // A single contiguous allocation for the active band. Water-free
    // neighbors only become document tiles if liquid actually reaches them.
    for (let k = 0; k < slots.length; k++) {
      if (!slots[k]) continue
      const ptr = slots[k] / 4,
        t = this.tiles.get(k)
      if (t) floats.set(t.data, ptr)
      // Spread first-write undo copies over the same batches as the solve.
      if (this.active.has(k)) this.before?.(k, t)
      if (t?.damp) floats.set(t.damp, ptr + N * STRIDE)
      floats.fill(0, ptr + (!t ? 0 : t.damp ? N * (STRIDE + 1) : N * STRIDE), ptr + stride / 4)
      if (t?.traps) blockBytes.set(t.traps, slots[k] + N * (STRIDE + 1) * 4)
      if (++batch % 32 === 0) yield
    }
    const gravity = Math.hypot(tilt.x, tilt.y)
    const diffusion = dispersion(spread, gravity, this.phase)
    const scale = 0.15 / Math.max(1, Math.abs(tilt.x) + Math.abs(tilt.y))
    this.pools ??= new Float32Array(slots.length * 128)
    this.pools.fill(0)
    const next = new Set<number>()
    for (let k = 0; k < slots.length; k++) {
      const addr = slots[k]
      if (!sweep[k]) continue
      if (++batch % 6 === 0) {
        yield
        prepare(id)
      }
      const x = (k % this.cols) * SIDE,
        y = Math.floor(k / this.cols) * SIDE
      const right = x + SIDE < this.width ? slots[k + 1] : 0,
        below = slots[k + this.cols] || 0
      const tile = this.tiles.get(k)
      const wind = tile?.wind
      if (wind) floats.set(wind, windPtr)
      const flags = (results[k] = engine.flow(
        addr,
        right,
        below,
        x,
        y,
        Math.min(64, this.width - x),
        Math.min(64, this.height - y),
        tilt.x * scale,
        tilt.y * scale,
        absorb,
        spread * 0.118,
        tooth,
        wind ? 1 : 0,
        tile?.traps ? 1 : 0,
        this.phase,
        this.cols,
        diffusion,
        water.diffusion / 50,
        water.edge / 50,
        2 ** ((water.drying - 50) / 25),
        tile?.oil || (right && this.tiles.get(k + 1)?.oil) || (below && this.tiles.get(k + this.cols)?.oil)
          ? 1
          : 0,
      ))
      if (gravity > 0.08 && flags & 16) this.pools.set(floats.subarray(poolPtr, poolPtr + 128), k * 128)
      if (wind && flags & 32) winds.set(k, floats.slice(windPtr, windPtr + N * 2))
    }
    if (gravity > 0.12) yield* drain(this, slots, tilt, absorb, tooth)
    const runs = gravity > 0.08 && water.drips ? runoff(this, this.pools, tilt, absorb, water) : []
    const status = results.slice(0, slots.length)
    return {
      count,
      commit: () => {
        this.phase = (this.phase + 1) & 3
        this.runs = runs
        for (let k = 0; k < slots.length; k++) {
          const flags = status[k],
            ptr = slots[k] / 4
          // Include a dry neighbor that caught and immediately fixed a trace
          // of color, even if no water survived that crossing (bit 128).
          if (!(flags & (16 | 128)) && !this.active.has(k)) continue
          const tile = this.touch(k, 'indirect', flags >>> 16)
          tile.data.set(floats.subarray(ptr, ptr + N * STRIDE))
          if (flags & 64) tile.raised = true
          if (flags & 512) {
            const start = slots[k] + N * (STRIDE + 1) * 4
            tile.traps ??= new Uint8Array(N)
            tile.traps.set(blockBytes.subarray(start, start + N))
          }
          tile.edges = flags & 15
          if (flags & 16) {
            next.add(k)
            tile.damp ??= new Float32Array(N)
            tile.damp.set(floats.subarray(ptr + N * STRIDE, ptr + N * (STRIDE + 1)))
          } else tile.damp = undefined
          tile.wind = winds.get(k)
        }
        this.active = next
      },
    }
  }
}

// Only one live tick uses the shared scratch arena. Starting a replay
// invalidates suspended work, even if it happens in a different Studio.
let generation = 0
export function* transport(layers: Layer[], id: Paper, tilt: Vec, water = defaultWater) {
  const token = ++generation
  const commits: (() => void)[] = []
  let count = 0
  for (const layer of layers) {
    if (!layer.active.size) continue
    const stage = layer.stage(id, tilt, count, water)
    for (;;) {
      const next = stage.next()
      if (next.done) {
        count = next.value.count
        commits.push(next.value.commit)
        break
      }
      yield
      if (token !== generation) return false
    }
  }
  for (const commit of commits) commit()
  return true
}
