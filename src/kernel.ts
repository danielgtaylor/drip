import binary from './kernel.generated.ts'
import { noise, pools, reflectance, texture, type Paper } from './materials.ts'

// The browser, native view, tests and replay all run the same binary.
// Views into scratch memory are refreshed together after memory grows.
type Engine = {
  memory: WebAssembly.Memory
  __heap_base: WebAssembly.Global
  buffer: (index: number) => number
  blockSize: () => number
  mappedTile: () => number
  lowerTile: () => number
  decodeFilm: () => number
  encodePaste: (ground: number, body: number, touched: number) => void
  decodePaste: () => number
  brushBuffer: (index: number) => number
  pickupBuffer: (index: number) => number
  startPickup: (
    shape: number, x: number, y: number, tx: number, ty: number, radius: number, pressure: number,
    size: number, tooth: number, grain: number, capacity: number, strength: number,
  ) => void
  measurePickup: (ptr: number, left: number, top: number, right: number, bottom: number) => number
  spreadPickup: () => void
  exchangePickup: (slot: number, ptr: number, count: number, ground: number, film: number) => number
  finishPickup: () => void
  loadBrush: (
    shape: number, first: number, bristles: number, coat: number, smear: number,
    collect: number, legacy: number, code: number, px: number, py: number,
    x: number, y: number, tx: number, ty: number, radius: number,
    pressure: number, prior: number, expansion: number, curvature: number,
    count: number, irregular: number, softness: number, deflection: number,
    load: number, charge: number, texture: number, tooth: number,
    size: number, thickness: number, stiffness: number, bed: number,
    red: number, green: number, blue: number, metal: number,
  ) => void
  oilSize: () => number
  oilBuffer: (slot: number, field: number) => number
  oilTile: (
    slot: number, tx: number, ty: number, left: number, top: number, right: number, bottom: number,
    ground: number, film: number, plain: number,
  ) => number
  brushVolume: () => number
  brushPicked: () => number
  brushBed: () => number
  fiberBuffer: () => number
  dragStride: () => number
  startDrag: (
    x: number, y: number, ux: number, uy: number, half: number, depth: number,
    round: number, force: number, curl: number, relief: number, pressure: number,
    lanes: number, smooth: number, bristles: number,
  ) => void
  gatherOil: (
    slot: number, tx: number, ty: number, left: number, top: number, right: number, bottom: number,
    ground: number, fresh: number, contacts: number,
  ) => number
  dragState: () => number
  splitOil: (slot: number, contacts: number, count: number) => void
  mixOil: () => void
  returnOil: (slot: number, contacts: number, count: number, ground: number, fresh: number, film: number) => number
  fibers: () => void
  pinOil: (left: number, height: number, right: number, mass: number, film: number, index: number) => number
  wetness: (damp: number, body: number) => void
  shadows: (
    lx: number,
    ly: number,
    depth: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    long: number,
  ) => void
  shade: (
    x: number,
    y: number,
    depth: number,
    lx: number,
    ly: number,
    gloss: number,
    shadow: number,
    oil: number,
    damp: number,
    relief: number,
    width: number,
    height: number,
    raised: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    cast: number,
  ) => void
  drain: (
    block: number,
    cols: number,
    width: number,
    height: number,
    x: number,
    y: number,
    dx: number,
    dy: number,
    mx: number,
    my: number,
    blend: number,
    pull: number,
    tooth: number,
    raised: number,
    lean: number,
  ) => void
  stream: (
    cols: number,
    width: number,
    height: number,
    sx: number,
    sy: number,
    span: number,
    nx: number,
    ny: number,
    x: number,
    y: number,
    dx: number,
    dy: number,
    radius: number,
    rate: number,
    absorb: number,
    gx: number,
    gy: number,
    supply: number,
    raised: number,
    widthScale: number,
  ) => number
  flow: (
    block: number,
    right: number,
    below: number,
    x: number,
    y: number,
    w: number,
    h: number,
    gx: number,
    gy: number,
    absorb: number,
    spread: number,
    tooth: number,
    wind: number,
    granulating: number,
    phase: number,
    cols: number,
    diffusion: number,
    mobility: number,
    edge: number,
    drying: number,
    raised: number,
  ) => number
}
// Plain loops here and below. A callback for each element is much slower,
// and the app waits for this module before it can show anything.
const text = atob(binary)
const bytes = new Uint8Array(text.length)
for (let i = 0; i < bytes.length; i++) bytes[i] = text.charCodeAt(i)
export const engine = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Engine
const base = Number(engine.__heap_base.value)
export const stride = engine.blockSize()
export const address = (slot: number) => base + stride * slot
let paper: Paper | undefined
export let floats = new Float32Array(engine.memory.buffer)
export let pointers = new Int32Array(engine.memory.buffer, engine.buffer(9), 4096)
export let results = new Uint32Array(engine.memory.buffer, engine.buffer(10), 4096)
export const windPtr = engine.buffer(4) / 4
export const poolPtr = engine.buffer(5) / 4
export const oilPtr = engine.buffer(6) / 4
export const waterPtr = engine.buffer(14) / 4
export const borderPtr = engine.buffer(12) / 4
export const shadowPtr = engine.buffer(16) / 4
export let finishes = new Uint16Array(engine.memory.buffer, engine.buffer(17), 4096)
export const dampPtr = engine.buffer(13) / 4
export const paperStainPtr = engine.buffer(19) / 4
export const cellPtr = engine.buffer(7) / 4
export const pixelPtr = engine.buffer(8)
export let blockBytes = new Uint8Array(engine.memory.buffer)
export let pixelBytes = new Uint8ClampedArray(engine.memory.buffer, pixelPtr, 16384)

// Mixed-scale surface wells. The ridges govern the motion of a film on oil.
const surface = texture('cold')
export const wells = new Float32Array(pools.length)
for (let i = 0; i < wells.length; i++) wells[i] = 0.29 * pools[i] + 0.68 * surface[i] - noise[i] * 0.23
floats.set(pools, engine.buffer(11) / 4)
floats.set(wells, engine.buffer(1) / 4)
floats.set(noise, engine.buffer(2) / 4)
floats.set(reflectance, engine.buffer(3) / 4)
engine.fibers()

function reserve(end: number) {
  const need = end - floats.byteLength
  if (need > 0) {
    engine.memory.grow(Math.ceil(need / 65536))
    floats = new Float32Array(engine.memory.buffer)
    pointers = new Int32Array(engine.memory.buffer, engine.buffer(9), 4096)
    results = new Uint32Array(engine.memory.buffer, engine.buffer(10), 4096)
    blockBytes = new Uint8Array(engine.memory.buffer)
    finishes = new Uint16Array(engine.memory.buffer, engine.buffer(17), 4096)
    pixelBytes = new Uint8ClampedArray(engine.memory.buffer, pixelPtr, 16384)
  }
}

// A brush can interrupt a staged water tick. Place its tiles and contacts
// beyond the fluid workspace. The contacts are temporary, but oilScratch
// keeps the tiles here between calls. Water can only take those bytes by
// raising fluidEnd. That moves the address returned here, which makes
// oilScratch start with empty slots. Never use this space for anything else:
// it would silently corrupt the kept tiles.
let fluidEnd = base
export function oilSpace(bytes: number) {
  reserve(fluidEnd + bytes)
  return fluidEnd
}

export function prepare(id: Paper, count = 0) {
  if (count) {
    fluidEnd = Math.max(fluidEnd, address(count))
    reserve(fluidEnd)
  }
  if (paper !== id) {
    floats.set(texture(id), engine.buffer(0) / 4)
    paper = id
  }
}
