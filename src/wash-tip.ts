import { stainTufts } from './bristles.ts'
import { clamp, type Residue } from './materials.ts'

// Water shares color between neighboring bundles more freely than oil.
// Keep this cross-section and the rates in sync with gpu/dab.wgsl.
export const washBands = 16

export class WashTip {
  held = new Float32Array(washBands * 4)
  tip = new Float32Array(washBands * 4)
  // Pigment, flakes, contact area and mobile paint, per bundle.
  samples = new Float32Array(washBands * 6)
  touched = false

  constructor(fresh: Residue, residue?: Residue) {
    for (let i = 0; i < washBands; i++) this.held.set(fresh, i * 4)
    if (residue) stainTufts(this.held, washBands, residue)
    this.tip.set(this.held)
  }

  preview(): WashTip {
    return Object.assign(Object.create(WashTip.prototype), this, {
      held: this.held.slice(), tip: this.tip.slice(), samples: new Float32Array(this.samples.length),
    })
  }

  exchange(fresh: Residue, water: number, rate: number) {
    const { samples, held, tip } = this
    const share = 0.08 + 0.2 * water
    for (let i = 0; i < washBands; i++) {
      const j = i * 6
      const left = Math.max(0, i - 1) * 6, right = Math.min(washBands - 1, i + 1) * 6
      const area = samples[j + 4] + share * (samples[left + 4] + samples[right + 4])
      if (!area) continue
      this.touched = true
      const mass = samples[j + 5] + share * (samples[left + 5] + samples[right + 5])
      for (let k = 0; k < 4; k++) {
        const q = i * 4 + k
        const base = held[q] + rate * ((fresh[k] ?? 0) - held[q])
        const stain = samples[j + k] + share * (samples[left + k] + samples[right + k])
        const diff = (stain - base * mass) / area
        tip[q] = base + 0.78 * diff
        held[q] = base + 0.24 * diff
      }
      tip[i * 4 + 3] = clamp(tip[i * 4 + 3])
      held[i * 4 + 3] = clamp(held[i * 4 + 3])
    }
    samples.fill(0)
  }
}
