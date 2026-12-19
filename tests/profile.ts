// Manual CPU probe, separate from the fast unit tests. Same paper, paths,
// light, fixed steps and full print resolution on each run.
import { Layer } from '../src/paint.ts'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, defaultLight } from '../src/materials.ts'
import { renderTile } from '../src/render.ts'

function stats(times: number[]) {
  times.sort((a, b) => a - b)
  return [0.5, 0.95].map((q) => times[Math.floor(times.length * q)].toFixed(2)).join(' / ')
}

function profile(width: number, paths: number, tilt: number, frames: number) {
  const layer = new Layer(1800, 1200)
  const pixels = new Uint8ClampedArray(64 * 64 * 4)
  const brush = { ...defaultBrush, size: width, water: 85 }
  const moves: number[] = [],
    flow: number[] = [],
    shade: number[] = [],
    combined: number[] = []
  for (let s = 0; s < paths; s++) {
    const stroke = new Stroke(layer, brush, 'paint', 'cold', 121 + s)
    for (let i = 0; i <= 50; i++) {
      const t = performance.now()
      stroke.to({ x: 280 + i * 24, y: 280 + s * width * 1.05 + Math.sin(i * 0.12) * 90, pressure: 0.92 })
      if (i > 0) moves.push(performance.now() - t)
    }
  }
  for (let i = 0; i < frames + 4; i++) {
    const start = performance.now()
    layer.step('cold', { x: 0, y: tilt })
    const middle = performance.now()
    for (const key of layer.changed) renderTile(layer, layer.tiles.get(key)!, 'cold', defaultLight, pixels)
    layer.changed.clear()
    const end = performance.now()
    if (i >= 4) {
      flow.push(middle - start)
      shade.push(end - middle)
      combined.push(end - start)
    }
  }
  return {
    width,
    paths,
    tilt,
    move: stats(moves),
    physics: stats(flow),
    shading: stats(shade),
    total: stats(combined),
  }
}
profile(48, 1, 0.65, 10)
console.log(
  'Milliseconds, median / p95. Move measures 24 px, total measures one physics tick and CPU shading.',
)
console.table([profile(64, 1, 0, 40), profile(128, 2, 0.72, 30), profile(220, 3, 0.72, 20)])

// Separate the cost of sculpting and dragging existing relief from the
// clock. Both passes use the same distance and stop on the printed sheet.
function comb(
  size: number, shape: 'flat' | 'round' | 'knife' = 'flat', pressure = 0.95,
  path = { x: 400, steps: 40, stride: 24 },
) {
  const layer = new Layer(1800, 1200)
  const brush = {
    ...defaultBrush,
    medium: 'oil',
    size,
    shape,
    split: shape === 'knife' ? '#ffcc17' : undefined,
  } as const
  const move = (tool: 'paint' | 'smudge', vertical: boolean) => {
    const stroke = new Stroke(layer, brush, tool, 'cold', 714)
    const times: number[] = []
    for (let i = 0; i <= path.steps; i++) {
      const t = performance.now()
      const x = path.x + i * path.stride
      stroke.to({ x, y: 560 + Math.sin(i * 0.17) * (vertical ? size * 0.25 : 0), pressure })
      if (i > 0) times.push(performance.now() - t)
    }
    stroke.finish()
    return stats(times)
  }
  return {
    shape,
    size,
    pressure,
    oil: move('paint', false),
    rework: move('paint', true),
    smudge: move('smudge', false),
  }
}
console.log('Milliseconds per 24 px of brush travel over oil, median / p95. Shading excluded.')
comb(64, 'knife')
console.table([
  comb(64), comb(128), comb(220), comb(350, 'flat', 0.4), comb(350, 'flat', 0.98), comb(350, 'round', 0.98),
  comb(64, 'knife'), comb(128, 'knife'), comb(220, 'knife'), comb(350, 'knife', 0.98),
])
const sweep = { x: 60, steps: 15, stride: 112 }
console.log('Full-width sweep, milliseconds per 112 px move, median / p95. Shading excluded.')
console.table([comb(210, 'round', 0.94, sweep), comb(210, 'flat', 0.94, sweep)])
