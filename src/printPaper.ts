import { fibers, index, noise, papers, randomSource, type Paper } from './materials.ts'

// A finer surface embedded in the native sheet. Build in 4× coordinates so
// the same strands land under the same pigment at either print density.
// The four channels encode height, two slopes and fine granulation.
export type PrintPaper = ReturnType<typeof printPaper>

export function printPaper(id: Paper, scale: number) {
  const steps = paperSteps(id, scale)
  for (;;) {
    const next = steps.next()
    if (next.done) return next.value
  }
}

// Live zoom prepares the same texture in short slices between input events.
export function* paperSteps(id: Paper, scale: number) {
  const woven = id === 'linen' || id === 'raw'
  const laid = id === 'kraft' || id === 'charcoal'
  const random = randomSource(0x6ce1)
  const side = 1024
  const at = (x: number, y: number) => (y & 1023) * side + (x & 1023)
  const h = new Float32Array(side * side)
  for (let y = 0; y < side; y++) {
    if (!(y & 31)) yield
    for (let x = 0; x < side; x++) {
      const i = index(x, y)
      let z = fibers[i] * 0.255 + noise[i] * 0.1
      if (woven) {
        // Thread centres in texture() fall one native pixel into each
        // four-pixel period. Alternate which yarn rides over the other.
        const u = ((x - 5.5) * Math.PI) / 16,
          v = ((y - 5.5) * Math.PI) / 16
        const warp = Math.cos(u),
          weft = Math.cos(v)
        const over = warp * weft
        z +=
          0.24 *
          (Math.sin(u * 10 + Math.sin(v * 2)) * warp * warp * (1 + over) +
            Math.sin(v * 10 - Math.sin(u * 2)) * weft * weft * (1 - over))
      }
      h[at(x, y)] = z
    }
  }
  // Deposit curved, tapered fibres into a wrapping height field. A
  // continuous footprint prevents angular steps along individual fibres.
  const count = woven ? 46000 : 112000
  for (let i = 0; i < count; i++) {
    if (!(i & 4095)) yield
    let x = random() * side,
      y = random() * side
    const theta = woven
      ? ((i % 2) * Math.PI) / 2 + (random() - 0.5) * 0.24
      : laid && random() < 0.72
        ? (random() - 0.5) * 0.49
        : random() * 2 * Math.PI
    let dx = Math.cos(theta),
      dy = Math.sin(theta)
    const bend = (random() - 0.5) * (woven ? 0.012 : 0.09)
    const length = 5 + Math.floor(random() ** 2 * (laid ? 42 : 21))
    const amplitude = (random() - 0.48) * (woven ? 0.62 : 0.76)
    for (let j = 0; j < length; j++) {
      const a = Math.floor(x),
        b = Math.floor(y)
      const u = x - a,
        v = y - b
      const c = amplitude * Math.min(1, (j + 1) / 4, (length - j) / 4)
      h[at(a, b)] += c * (1 - u) * (1 - v)
      h[at(a + 1, b)] += c * u * (1 - v)
      h[at(a, b + 1)] += c * (1 - u) * v
      h[at(a + 1, b + 1)] += c * u * v
      x += dx
      y += dy
      dx -= dy * bend
      dy += dx * bend
    }
  }
  const step = 4 / scale,
    size = side / step
  const pixels = new Uint8ClampedArray(size * size * 4)
  const depth = papers[id].depth
  const light = new Int8Array(size * size)
  for (let y = 0, i = 0; y < side; y += step) {
    if (!(y & 63)) yield
    for (let x = 0; x < side; x += step, i++) {
      let z = 0,
        gx = 0,
        gy = 0,
        fleck = 0
      for (let b = y; b < y + step; b++)
        for (let a = x; a < x + step; a++) {
          z += h[at(a, b)]
          fleck += noise[index(a + 177, b + 53)]
          gx += h[at(a + 1, b)] - h[at(a - 1, b)]
          gy += h[at(a, b + 1)] - h[at(a, b - 1)]
        }
      const inv = 1 / (step * step)
      pixels[4 * i] = 128 + z * inv * 188
      pixels[4 * i + 1] = 128 + gx * inv * 146
      pixels[4 * i + 2] = 128 + gy * inv * 146
      pixels[4 * i + 3] = 128 + fleck * inv * 127
      // Match the direction of the light used by paperPixels().
      light[i] = Math.max(-127, Math.min(127, Math.round(depth * inv * (z * 10 + (gx + gy) * 17))))
    }
  }
  return { size, pixels, light, depth }
}

export async function preparePaper(id: Paper, scale: number, alive: () => boolean) {
  const work = paperSteps(id, scale)
  while (alive()) {
    const deadline = performance.now() + 4
    do {
      const next = work.next()
      if (next.done) return next.value
    } while (performance.now() < deadline)
    await new Promise(requestAnimationFrame)
  }
}
