import { clamp, type Environment } from './materials.ts'
import { engine, floats } from './kernel.ts'

// A small HDR map of the lights seen by a reflective surface. Keep the
// scenes procedural so they travel with a project, even when offline.
const size = 128
const maps = new Map<Environment, Float32Array>()
const smooth = (x: number) => {
  x = clamp(x)
  return x * x * (3 - 2 * x)
}

function radiance(scene: Environment) {
  const map = new Float32Array(size * size * 4)
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const x = (2 * i) / (size - 1) - 1,
        y = (2 * j) / (size - 1) - 1
      const k = (j * size + i) * 4
      if (scene === 'studio') {
        // A broad key and two curved reflectors. Let each fall off smoothly
        // so a moving light sweeps across a stroke even on a flat blade face.
        const u = x + 0.4 * y + 0.2 * y * y
        const key = Math.exp(-16 * u * u)
        const rim = Math.exp(-120 * (u - 0.52) ** 2)
        const bounce = Math.exp(-72 * (x + 0.7 - 0.14 * y * y) ** 2)
        const fill = 0.21 + 0.21 * smooth(0.5 - y)
        map[k] = fill + key * 2.28 + rim * 1.58 + bounce * 1.58
        map[k + 1] = fill + key * 2.22 + rim * 1.6 + bounce * 1.6
        map[k + 2] = fill * 1.07 + key * 2.16 + rim * 1.72 + bounce * 1.63
      } else if (scene === 'window') {
        const u = x - 0.13 * y,
          v = y + 0.08 * x
        const pane =
          Math.abs(u) < 0.64 &&
          Math.abs(v) < 0.71 &&
          Math.abs(v + 0.09) > 0.035 &&
          Math.abs(Math.abs(u) - 0.2) > 0.03
            ? 1.89 - 0.65 * y
            : 0
        const wall = 0.28 + 0.28 * smooth(6 * (y - 0.6))
        map[k] = wall + pane * 0.89
        map[k + 1] = wall + pane
        map[k + 2] = wall + pane * 1.24
      } else {
        // Cool sky, warm horizon and a low disk reflected in the water.
        const v = y + 0.1
        const sky = smooth(-32 * v) * (1.4 + v)
        const haze = 1.3 / (1 + 58 * v * v)
        const sun = 3.1 / (1 + 57 * ((x - 0.24) ** 2 + (v + 0.09) ** 2))
        const water = smooth(10 * v) * (0.33 + 0.15 * Math.sin(v * 49))
        map[k] = 0.17 + sky * 0.45 + haze + sun + water
        map[k + 1] = 0.14 + sky * 0.72 + haze * 0.48 + sun * 0.86 + water
        map[k + 2] = 0.25 + sky + haze * 0.25 + sun * 0.55 + water * 1.3
      }
    }
  }
  maps.set(scene, map)
  return map
}

// Separable rolling sums approximate the angular spread of the reflected
// lobe. Filter once on a finish change, never per tile or light movement.
const scratch = new Float32Array(size * size * 4)
function blur(src: Float32Array, dst: Float32Array, radius: number) {
  for (let y = 0; y < size; y++) {
    for (let c = 0; c < 3; c++) {
      const row = y * size * 4 + c
      let sum = src[row] * radius
      for (let x = 0; x <= radius; x++) sum += src[row + 4 * x]
      for (let x = 0; x < size; x++) {
        dst[(x * size + y) * 4 + c] = sum / (2 * radius + 1)
        sum += src[row + 4 * Math.min(size - 1, x + radius + 1)] - src[row + 4 * Math.max(0, x - radius)]
      }
    }
  }
}
let current: Environment | undefined,
  lastRadius = -1
export function prepareEnvironment(scene: Environment = 'studio', polish = 68) {
  const radius = Math.round(19 * (1 - polish / 100) ** 1.55)
  if (current === scene && lastRadius === radius) return
  const src = maps.get(scene) ?? radiance(scene)
  // One broad lobe per environment, shared by every satin oil stroke.
  if (current !== scene) {
    const soft = engine.buffer(18) / 4
    const haze = floats.subarray(soft, soft + src.length)
    blur(src, scratch, 21)
    blur(scratch, haze, 21)
    blur(haze, scratch, 21)
    blur(scratch, haze, 21)
  }
  const start = engine.buffer(15) / 4
  const dst = floats.subarray(start, start + src.length)
  if (radius) {
    blur(src, scratch, radius)
    blur(scratch, dst, radius)
    blur(dst, scratch, radius)
    blur(scratch, dst, radius)
  } else dst.set(src)
  current = scene
  lastRadius = radius
}
