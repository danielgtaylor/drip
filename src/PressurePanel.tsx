import { useLayoutEffect, useRef } from 'preact/hooks'
import { Choice, Range, Switch } from './controls.tsx'
import { clamp } from './materials.ts'
import { BrushPressure, defaultFirmness, listenForForce, tabletSample, type FingerRange, type PressureSettings } from './pressure.ts'

type Props = {
  settings: PressureSettings
  range: FingerRange
  set: (next: PressureSettings) => void
}

// Exercise the same input mapping as the canvas without creating any history.
// A finger roll here also teaches the painting surface the range of this touch.
function TestPad({ settings, range }: Omit<Props, 'set'>) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const source = useRef<HTMLSpanElement>(null)
  const reading = useRef<HTMLOutputElement>(null)
  useLayoutEffect(() => {
    const pad = canvas.current!
    const ctx = pad.getContext('2d')!
    let stroke: BrushPressure | undefined
    let pointer: number | undefined
    let x = 0, y = 0
    const report = (pressure: number, label: string) => {
      source.current!.textContent = label
      reading.current!.value = Math.round(pressure * 100) + '%'
    }
    const clear = () => ctx.clearRect(0, 0, pad.width, pad.height)
    function mark(value: number, px = x, py = y) {
      const size = stroke?.size
      report(value, (stroke?.source ?? 'Pen') + (size ? ' · ' + Math.round(size) + ' px' : ''))
      ctx.lineCap = 'round'
      ctx.strokeStyle = '#326ad9'
      ctx.lineWidth = 4 + value * 58
      ctx.beginPath()
      ctx.moveTo(x, y)
      ctx.lineTo(px, py)
      ctx.stroke()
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
        clear()
        stroke = e.pointerType === 'pen' || force ? undefined : new BrushPressure(e, settings, range, window.dripForce)
        x = px
        y = py
      }
      if (stroke) mark(e.type === 'pointerdown' ? stroke.value : stroke.sample(e), px, py)
      else if (typeof force === 'number') mark(clamp(Math.sqrt(force), 0.05), px, py)
    }
    function down(e: PointerEvent) {
      if (pointer !== undefined || e.button !== 0) return
      e.preventDefault()
      pad.setPointerCapture(e.pointerId)
      pointer = e.pointerId
      draw(e)
    }
    function up(e: PointerEvent) {
      if (e.pointerId !== pointer) return
      stroke = undefined
      pointer = undefined
    }
    clear()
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
  }, [settings, range])
  return (
    <div class="pressure-test">
      <div><span ref={source} /><output ref={reading} aria-label="Test pressure" aria-live="off" /></div>
      <canvas ref={canvas} width={536} height={174} aria-label="Test a brush stroke" />
    </div>
  )
}

export function PressurePanel({ settings, range, set }: Props) {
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
          ? 'Press on a Force Touch trackpad or roll from fingertip to pad on a touchscreen. Drip uses speed if neither signal is available.'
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
      <TestPad settings={settings} range={range} />
      <p class="hint">A pen always uses its own pressure.</p>
      <hr />
      <Switch label="Second finger or wheel" value={settings.manual} set={(manual) => set({ ...settings, manual })} />
      {settings.manual && <p class="hint">While painting, slide a second finger up or down, or scroll, to override pressure for the rest of the stroke.</p>}
    </>
  )
}
