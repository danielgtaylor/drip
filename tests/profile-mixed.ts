// Compare the same moving wash on paper, oil and metal. Run manually.
import { Layer } from '../src/paint.ts'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, defaultLight, type Brush, type Light } from '../src/materials.ts'
import { paintChanges, renderTile } from '../src/render.ts'

const light: Light = {
  ...defaultLight,
  x: -0.72,
  y: -0.47,
  shadow: 80,
  reflection: 80,
  polish: 75,
  environment: 'window',
}
const tilt = { x: 0.14, y: 0.74 }
const percentile = (times: number[], q = 0.5) =>
  +times.sort((a, b) => a - b)[Math.floor(times.length * q)].toFixed(2)

// Use the live dirty rectangles, without browser compositing or a GPU.
const ctx = {
  createImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4) }),
  putImageData() {},
} as unknown as CanvasRenderingContext2D

type Surface = 'paper' | 'oil' | 'metal'
function sheet(medium: Surface, moves?: number[]) {
  const layer = new Layer(1800, 1200)
  const stroke = (brush: Partial<Brush>, seed: number) =>
    new Stroke(layer, { ...defaultBrush, ...brush }, 'paint', 'cold', seed)
  if (medium !== 'paper') {
    for (let i = 0; i < 9; i++) {
      const pen = stroke(
        {
          medium: 'oil',
          metallic: medium === 'metal',
          texture: 61,
          thickness: 85,
          size: i % 2 ? 74 : 92,
          shape: i % 2 ? 'knife' : 'flat',
          color: i % 2 ? '#e7b138' : '#bb5321',
        },
        923 + i,
      )
      for (let j = 0; j < 20; j++) {
        const y = 237 + i * 60 + 61 * Math.sin(0.35 * i + j * 0.42)
        pen.to({ x: 322 + 56 * j, y, pressure: 0.94 })
      }
      pen.finish()
    }
  }
  if (moves) paintChanges(layer, ctx, 'cold', light)
  for (let i = 0; i < 2; i++) {
    const pen = stroke({ size: 156, water: 86, load: 85, color: i ? '#04569c' : '#05a695' }, 981 + i)
    for (let j = 0; j <= 50; j++) {
      const y = 345 + i * (156 * 1.1) + 87 * Math.sin(0.12 * j)
      const start = performance.now()
      pen.to({ x: 280 + 24 * j, y, pressure: 0.94 })
      if (moves) {
        paintChanges(layer, ctx, 'cold', light)
        if (j > 0) moves.push(performance.now() - start)
      }
    }
    pen.finish()
  }
  return layer
}

function moving(medium: Surface) {
  const moves: number[] = [],
    flow: number[] = [],
    shade: number[] = [],
    total: number[] = []
  const layer = sheet(medium, moves)
  paintChanges(layer, ctx, 'cold', light)
  for (let i = 0; i < 35; i++) {
    const start = performance.now()
    layer.step('cold', tilt)
    const middle = performance.now()
    paintChanges(layer, ctx, 'cold', light)
    const end = performance.now()
    if (i < 5) continue
    flow.push(middle - start)
    shade.push(end - middle)
    total.push(end - start)
  }
  return {
    medium,
    draw: percentile(moves),
    drawP95: percentile(moves, 0.95),
    physics: percentile(flow),
    shading: percentile(shade),
    tick: percentile(total),
    tickP95: percentile(total, 0.95),
  }
}
console.log('Median and p95 CPU ms. Draw covers a 24 px move and shading. Tick covers physics and shading.')
console.table([moving('paper'), moving('oil'), moving('metal')])

const metal = sheet('metal')
for (let i = 0; i < 16; i++) metal.step('cold', tilt)
const tiles = Array.from(metal.active, (k) => metal.tiles.get(k)!)
const pixels = new Uint8ClampedArray(64 * 64 * 4)
function stationary(shadow: number, reflection: number) {
  const lamp = { ...light, shadow, reflection }
  const times = []
  for (let i = 0; i < 16; i++) {
    const start = performance.now()
    for (const t of tiles) renderTile(metal, t, 'cold', lamp, pixels)
    if (i >= 4) times.push(performance.now() - start)
  }
  return { shadow, reflection, shading: percentile(times) }
}
console.log(`Same ${tiles.length} wet metal tiles at tick 16, median CPU milliseconds to relight.`)
console.table([stationary(0, 0), stationary(80, 0), stationary(0, 80), stationary(80, 80)])
