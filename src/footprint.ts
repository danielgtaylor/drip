import { spread } from './bristles.ts'
import { riggerWidth } from './brush.ts'
import { hasBristles, type Brush, type Tool } from './materials.ts'

// Estimate initial contact in painting pixels, before splay, wear or flow.
// Keep this independent of the cursor's minimum visible diameter.
export function contactWidth(brush: Brush, tool: Tool, pressure: number) {
  const { shape, size } = brush
  if (tool === 'paint') {
    if (brush.medium === 'oil') {
      if (shape === 'knife' || shape === 'spray' || shape === 'stipple' || shape === 'tube')
        return Math.max(2.3, size * (shape === 'tube' ? 0.34 : 1) * (0.09 + 0.91 * pressure))
      if (brush.bristles !== undefined && hasBristles(shape)) return Math.max(2.1, size * spread(pressure))
      if (brush.pickup !== undefined) return Math.max(2.1, size * Math.min(0.2 + 0.8 * pressure, 1.38 * pressure))
    }
    if (shape === 'rigger') return Math.max(1, size * riggerWidth(pressure) + .36)
  }
  return Math.max(2.1, size * (0.2 + 0.8 * pressure))
}

export function footprintLabel(brush: Brush, tool: Tool, pressure: number, scale: number) {
  const shape = tool === 'paint' ? brush.shape : undefined
  const kind = shape === 'spray' || shape === 'stipple' ? 'Cluster' :
    shape === 'tube' ? 'Nozzle' : shape === 'knife' ? 'Blade' : shape === 'dry' ? 'Bristles' : 'Contact'
  const width = contactWidth(brush, tool, pressure) * scale
  return kind + ' ' + (width < 1 ? '<1' : '≈' + Math.round(width)) + ' px on screen'
}
