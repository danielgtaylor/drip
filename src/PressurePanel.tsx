import { useLayoutEffect, useRef } from 'preact/hooks'
import { Choice, Range, Switch } from './controls.tsx'
import { brushes, clamp, type Brush, type Tool } from './materials.ts'
import { contactWidth, footprintLabel } from './footprint.ts'
import './brush-help.css'
import { BrushPressure, defaultFirmness, listenForForce, pressureStart, tabletSample, type FingerRange, type PressureSettings } from './pressure.ts'

type Props = {
  brush: Brush
  tool: Tool
  scale: number
  settings: PressureSettings
  range: FingerRange
  set: (next: PressureSettings) => void
}

// Exercise the same input mapping as the canvas without creating any history.
// A finger roll here also teaches the painting surface the range of this touch.
function TestPad({ settings, range, brush, tool, scale }: Omit<Props, 'set'>) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const source = useRef<HTMLSpanElement>(null)
  const reading = useRef<HTMLOutputElement>(null)
  const footprint = useRef<HTMLSpanElement>(null)
  const shape = tool === 'paint' ? brush.shape : 'round'
  const scatter = shape === 'spray' || shape === 'stipple'
  // Use one scale for the entire stroke, including a full-pressure press.
  const full = contactWidth(brush, tool, 1) * scale
  const reduction = Math.max(1, Math.ceil(full / 128))
  const height = Math.max(87, Math.ceil(full / reduction) + 18)
  useLayoutEffect(() => {
    const pad = canvas.current!
    const ctx = pad.getContext('2d')!
    let stroke: BrushPressure | undefined
    let pointer: number | undefined
    let x = 0, y = 0
    let remaining = 0, angle = 0, peak = 0
    let moved = false, saved = false
    let trail: HTMLCanvasElement | undefined
    const report = (pressure: number, label: string) => {
      source.current!.textContent = label
      reading.current!.value = Math.round(pressure * 100) + '%'
      footprint.current!.textContent = footprintLabel(brush, tool, pressure, scale)
    }
    const clear = () => ctx.clearRect(0, 0, pad.width, pad.height)
    function mark(value: number, px = x, py = y) {
      const size = stroke?.size
      report(value, (stroke?.source ?? 'Pen') + (size ? ' · ' + Math.round(size) + ' px' : ''))
      const width = Math.max(1.5, contactWidth(brush, tool, value) * scale / reduction * pad.width / Math.max(1, pad.clientWidth))
      const distance = Math.hypot(px - x, py - y)
      if (distance) {
        angle = Math.atan2(py - y, px - x)
        moved = true
        saved = false
      } else {
        // Tilt-only events and unloading update the reading without re-inking.
        if (width <= peak) return
        // Replace the pending dab at its widest pressure. After a drag, save
        // the existing trail only on the first squeeze at this position.
        if (moved && !saved) {
          trail ??= pad.cloneNode() as HTMLCanvasElement
          const base = trail.getContext('2d')!
          base.globalCompositeOperation = 'copy'
          base.drawImage(pad, 0, 0)
          saved = true
        }
        clear()
        if (saved) ctx.drawImage(trail!, 0, 0)
        remaining = 0
      }
      peak = width
      ctx.fillStyle = ctx.strokeStyle = '#326ad9'
      if (scatter) {
        // Illustrate the envelope, with spacing independent of pointer event rate.
        while (remaining <= distance) {
          const t = remaining / (distance || 1)
          const cx = x + t * (px - x), cy = y + t * (py - y)
          const spray = shape === 'spray'
          for (let i = 0; i < 18; i++) {
            const angle = i * 2.4 + cx + cy
            const d = width * (spray ? i / 36 : Math.sqrt(i / 18) * .39)
            const r = width * (spray ? .008 + .065 * (i % 7 / 6) ** 4 : .1)
            ctx.beginPath()
            ctx.arc(cx + Math.cos(angle) * d, cy + Math.sin(angle) * d, Math.max(.7, r), 0, Math.PI * 2)
            ctx.fill()
          }
          remaining += Math.max(4, width * .265)
        }
        remaining -= distance
      } else {
        ctx.lineCap = 'round'
        const hairs = shape === 'dry' ? Math.min(32, Math.max(1, Math.floor(width / 4))) : 1
        for (let i = 0; i < hairs; i++) {
          const offset = width * ((i + .5) / hairs - .5)
          const dx = -Math.sin(angle) * offset, dy = Math.cos(angle) * offset
          ctx.lineWidth = hairs === 1 ? width : width / hairs * (.25 + .15 * (i % 4))
          ctx.beginPath()
          if (!distance) {
            ctx.arc(x + dx, y + dy, ctx.lineWidth / 2, 0, Math.PI * 2)
            ctx.fill()
          } else {
            ctx.moveTo(x + dx, y + dy)
            ctx.lineTo(px + dx, py + dy)
            ctx.stroke()
          }
        }
      }
      x = px
      y = py
    }
    function draw(e: PointerEvent) {
      if (e.pointerId !== pointer) return
      const r = pad.getBoundingClientRect()
      const px = ((e.clientX - r.left) * pad.width) / r.width
      const py = ((e.clientY - r.top) * pad.height) / r.height
      const force = e.pointerType === 'pen' ? e.pressure : e.pointerType === 'mouse' && tabletSample()?.[0]
      if (e.type === 'pointerdown') {
        moved = saved = false
        angle = peak = 0
        const initialForce = pressureStart(e, settings.mode)
        stroke = e.pointerType === 'pen' || force ? undefined : new BrushPressure(e, settings, range, initialForce)
        x = px
        y = py
      }
      if (stroke) mark(e.type === 'pointerdown' ? stroke.value : stroke.sample(e), px, py)
      else if (typeof force === 'number') mark(clamp(Math.sqrt(force), 0.05), px, py)
    }
    function down(e: PointerEvent) {
      if (pointer !== undefined || e.button !== 0) return
      pad.setPointerCapture(e.pointerId)
      pointer = e.pointerId
      draw(e)
    }
    function up(e: PointerEvent) {
      if (e.pointerId !== pointer) return
      stroke = undefined
      pointer = undefined
    }
    x = pad.width / 2
    y = pad.height / 2
    mark(settings.firmness / 100)
    report(settings.firmness / 100, 'Try a stroke')
    pad.addEventListener('pointerdown', down)
    pad.addEventListener('pointermove', draw)
    pad.addEventListener('pointerup', up)
    pad.addEventListener('pointercancel', up)
    pad.addEventListener('lostpointercapture', up)
    const stop = settings.mode === 'auto' && listenForForce(pad, (raw, time) => {
      const value = stroke?.press(raw, time)
      if (value !== undefined) mark(value)
    })
    return () => {
      if (stop) stop()
      pad.removeEventListener('pointerdown', down)
      pad.removeEventListener('pointermove', draw)
      pad.removeEventListener('pointerup', up)
      pad.removeEventListener('pointercancel', up)
      pad.removeEventListener('lostpointercapture', up)
    }
  }, [settings, range, brush, tool, scale])
  return (
    <div class="pressure-test">
      <div>{tool === 'paint' ? brushes[shape] : 'Tip'} · {brush.size} px · {Math.round(scale * 100)}% zoom</div>
      <div class="footprint-reading"><span ref={footprint} />{reduction > 1 && <span>Pad 1:{reduction}</span>}</div>
      <div><span ref={source} /><output ref={reading} aria-label="Test pressure" aria-live="off" /></div>
      <canvas ref={canvas} width={536} height={2 * height} aria-label="Test a brush stroke" />
      <p class="hint">{scatter ? 'Size sets the spread of the dots. Individual drops are smaller.' :
        shape === 'tube' ? 'The nozzle is about a third of Size at full pressure.' :
        shape === 'dry' ? 'Pressure spreads the hairs. Gaps leave a broken mark.' :
        shape === 'knife' ? 'The blade spans this width. Its angle changes the cut.' :
        'This shows tip width. Paint, paper and movement shape the mark.'}</p>
    </div>
  )
}

export function PressurePanel({ settings, range, set, brush, tool, scale }: Props) {
  return (
    <>
      <Choice
        label="Pressure source"
        options={[['auto', 'Auto'], ['speed', 'Speed'], ['fixed', 'Fixed']]}
        value={settings.mode}
        set={(mode) => set({ ...settings, mode })}
      />
      <p class="hint">
        {settings.mode === 'auto'
          ? 'Press a Force Touch trackpad or roll your fingertip on a touchscreen. With a mouse, fast strokes taper. Choose Fixed for an even width.'
          : settings.mode === 'speed'
            ? 'Normal strokes stay at the chosen firmness. Slow down for a fuller stroke or flick to taper.'
            : 'Keep the brush at the same pressure throughout the stroke.'}
      </p>
      <Range
        label="Firmness"
        defaultValue={defaultFirmness}
        min={5}
        value={settings.firmness}
        set={(firmness) => set({ ...settings, firmness })}
      />
      <TestPad settings={settings} range={range} brush={brush} tool={tool} scale={scale} />
      <p class="hint">A pen always uses its own pressure.</p>
      <hr />
      <Switch label="Second finger or wheel" value={settings.manual} set={(manual) => set({ ...settings, manual })} />
      {settings.manual && <p class="hint">While painting, slide a second finger up or down, or scroll, to override pressure for the rest of the stroke.</p>}
    </>
  )
}
