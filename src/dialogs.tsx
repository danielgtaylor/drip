import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Eye,
  EyeOff,
  Plus,
  Trash2,
} from 'lucide'
import { Btn, Choice, Icon, Range } from './controls.tsx'
import type { Command, Sheet, Spec, Studio } from './studio.ts'
import { clamp, defaultBrush, hexColor, metals, paints, papers, rgb } from './materials.ts'
import type { Paper } from './materials.ts'
import { dab, paperIcon } from './swatches.ts'

const sizes = [
  { w: 1800, h: 1200 },
  { w: 2100, h: 1500 },
  { w: 2400, h: 1800 },
  { w: 1500, h: 1500 },
  { w: 1200, h: 900 },
]
function initialSize() {
  const phone = matchMedia('(max-width: 650px), (pointer: coarse) and (max-height: 500px)').matches
  return phone ? sizes.length - 1 : 0
}
function initialLayout() {
  // A portrait tablet with controls below the canvas can still have a
  // landscape painting area. Use the space that the paper actually fits.
  const frame = document.querySelector('.surface .frame')
  const portrait = frame ? frame.clientHeight > frame.clientWidth : innerHeight > innerWidth
  return portrait ? 'portrait' : 'landscape'
}
export function blankPaper(): Spec {
  const { w, h } = sizes[initialSize()]
  const portrait = initialLayout() === 'portrait'
  return { name: 'Untitled', width: portrait ? h : w, height: portrait ? w : h, paper: 'cold', sample: false }
}

export function NewPainting({
  create,
  hasWork,
  save,
}: {
  create: (spec: Spec) => void
  hasWork: boolean
  save: () => void
}) {
  const [name, setName] = useState('')
  const [index, setIndex] = useState(initialSize)
  const [layout, setLayout] = useState<'landscape' | 'portrait'>(initialLayout)
  const [paper, setPaper] = useState<Paper>('cold')
  const { w, h } = sizes[index]
  const width = layout === 'landscape' ? w : h,
    height = layout === 'landscape' ? h : w
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        create({ width, height, paper, name: name.trim() || 'Untitled', sample: false })
      }}
      class="new-form"
    >
      <label>
        Name
        <input
          type="text"
          placeholder="Untitled"
          maxLength={64}
          value={name}
          onInput={(e) => setName(e.currentTarget.value)}
        />
      </label>
      <label>
        Canvas size
        <span class="select-wrap">
          <select value={index} onChange={(e) => setIndex(+e.currentTarget.value)}>
            {sizes.map((s, i) => {
              const [x, y] = layout === 'landscape' ? [s.w, s.h] : [s.h, s.w]
              return <option value={i}>{x / 300} × {y / 300} in · {x} × {y} px</option>
            })}
          </select>
          <Icon i={ChevronDown} size={16} />
        </span>
      </label>
      {w !== h && (
        <div>
          <Choice
            label="Orientation"
            options={[
              ['landscape', 'Landscape'],
              ['portrait', 'Portrait'],
            ]}
            value={layout}
            set={setLayout}
          />
        </div>
      )}
      <label>
        Surface
        <span class="select-wrap">
          <select value={paper} onChange={(e) => setPaper(e.currentTarget.value as Paper)}>
            {Object.entries(papers).map(([id, s]) => (
              <option value={id}>{s.name}</option>
            ))}
          </select>
          <img src={paperIcon(paper)} alt="" />
        </span>
      </label>
      <small>
        {width} × {height} pixels at 300 dpi
      </small>
      {hasWork && (
        <p class="hint">
          Drip saves each painting separately on this device.{' '}
          <button type="button" class="link" onClick={save}>
            Save a project copy
          </button>{' '}
          for a backup.
        </p>
      )}
      <button class="primary">Create painting</button>
    </form>
  )
}

export function Thumbnail({ studio, sheet }: { studio: Studio; sheet: Sheet }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const c = ref.current!,
      ctx = c.getContext('2d')!
    ctx.clearRect(0, 0, c.width, c.height)
    // The CPU canvas can be several strokes behind the active surface.
    ctx.drawImage(studio.live?.display(sheet, true) ?? sheet.canvas, 0, 0, c.width, c.height)
  })
  return <canvas class="thumb" ref={ref} width="90" height="60" />
}
export function Layers({
  studio,
  act,
  update,
  drawing,
}: {
  studio: Studio
  act: (cmd: Command) => void
  update: () => void
  drawing: { current: boolean }
}) {
  const current = studio.current
  const adjusting = useRef<Extract<Command, { kind: 'change' }>>()
  const beforeDrag = useRef<number>()
  function opacity(value: number) {
    const last = studio.log.at(-1)
    if (adjusting.current && studio.live?.blocked && studio.log.length === beforeDrag.current) {
      // The first input is still waiting for the GPU checkpoint. Coalesce
      // samples without changing the opacity that Undo must preserve.
      adjusting.current.changes.opacity = value
    } else if (adjusting.current && last?.command === adjusting.current && last.layer === current.id) {
      adjusting.current.changes.opacity = value
      current.opacity = value
      update()
    } else {
      beforeDrag.current = studio.log.length
      adjusting.current = { kind: 'change', changes: { opacity: value } }
      act(adjusting.current)
    }
  }
  async function change(id: number, command?: Command) {
    // An open stroke keeps its layer until the pen lifts.
    if (drawing.current) return
    // Looking at layers is free of paint readback. Only hand off the wet
    // sheet when the selection actually changes. Wait for a previous edit
    // too, so a quick second tap cannot retarget a queued command.
    if (studio.live?.blocked || (id !== studio.selection && studio.live?.display(current)))
      await studio.live.sync(true)
    studio.selection = id
    if (command) act(command)
    else update()
  }
  return (
    <>
      <div class="layer-list">
        {[...studio.sheets].reverse().map((sheet) => (
          <div class={'layer ' + (sheet === current ? 'selected' : '')}>
            <button aria-current={sheet === current} onClick={() => change(sheet.id)}>
              <Thumbnail studio={studio} sheet={sheet} />
              {sheet.name}
            </button>
            <Btn
              icon={sheet.visible ? Eye : EyeOff}
              label={sheet.visible ? 'Hide ' + sheet.name : 'Show ' + sheet.name}
              size={17}
              onClick={() => change(sheet.id, { kind: 'change', changes: { visible: !sheet.visible } })}
            />
          </div>
        ))}
      </div>
      <div class="layer-actions">
        <Btn label="Add layer" icon={Plus} onClick={() => act({ kind: 'add' })} />
        <Btn
          label="Move down"
          disabled={current === studio.sheets[0]}
          icon={ArrowDown}
          onClick={() => act({ kind: 'lower' })}
        />
        <Btn
          label="Move up"
          disabled={current === studio.sheets.at(-1)}
          icon={ArrowUp}
          onClick={() => act({ kind: 'raise' })}
        />
        <Btn
          label="Delete layer"
          disabled={studio.sheets.length === 1}
          icon={Trash2}
          onClick={() => act({ kind: 'delete' })}
        />
      </div>
      <div
        onPointerDown={() => {
          adjusting.current = undefined
        }}
      >
        <Range label="Opacity" defaultValue={100} value={current.opacity} set={opacity} />
      </div>
      <button class="secondary" onClick={() => act({ kind: 'clear' })}>
        Clear layer
      </button>
    </>
  )
}

function hsv(color: string) {
  const [r, g, b] = rgb(color).map((c) => c / 255),
    max = Math.max(r, g, b),
    d = max - Math.min(r, g, b)
  const offset = d === 0 ? 0 : max === r ? (g - b) / d : max === g ? 2 + (b - r) / d : 4 + (r - g) / d
  return [(60 * offset + 360) % 360, max === 0 ? 0 : d / max, max]
}
function fromHSV(h: number, s: number, v: number) {
  function channel(n: number) {
    const k = (n + h / 60) % 6
    return 255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)))
  }
  return hexColor(channel(5), channel(3), channel(1))
}
export function ColorChooser({
  color,
  set,
  split,
}: {
  color: string
  set: (v: string, metal?: boolean) => void
  split?: boolean
}) {
  const [[h, s, v], update] = useState(() => hsv(color))
  const [text, write] = useState(color)
  function choose(c: string, metal?: boolean) {
    update(hsv(c))
    set(c, metal)
    write(c)
  }
  function adjust(deg: number, sat: number, val: number) {
    update([deg, sat, val])
    const hex = fromHSV(deg, sat, val)
    set(hex)
    write(hex)
  }
  function drag(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement
    const r = el.getBoundingClientRect()
    adjust(h, clamp((e.clientX - r.x) / r.width), 1 - clamp((e.clientY - r.y) / r.height))
  }
  return (
    <div class="color-choice">
      <div
        class="spectrum"
        role="slider"
        tabIndex={0}
        aria-label="Saturation and brightness"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(s * 100)}
        aria-valuetext={'Saturation ' + Math.round(s * 100) + '%, brightness ' + Math.round(v * 100) + '%'}
        style={{ backgroundColor: fromHSV(h, 1, 1) }}
        onKeyDown={(e) => {
          const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0,
            dy = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0
          if (!dx && !dy) return
          e.preventDefault()
          const step = e.shiftKey ? 0.1 : 0.01
          adjust(h, clamp(s + dx * step), clamp(v + dy * step))
        }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          drag(e)
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) drag(e)
        }}
      >
        <span style={{ background: color, left: s * 100 + '%', top: (1 - v) * 100 + '%' }} />
      </div>
      <Range
        label="Hue"
        hue
        unit="°"
        max={360}
        value={Math.round(h)}
        defaultValue={Math.round(hsv(split ? '#fff0bf' : defaultBrush.color)[0])}
        set={(degrees) => adjust(degrees, s, v)}
      />
      <div class="text-row">
        <div class="big-dab" style={{ background: color }} />
        <input
          aria-label="Hex color"
          type="text"
          value={text}
          maxLength={7}
          spellcheck={false}
          onInput={(e) => {
            const value = e.currentTarget.value
            write(value)
            if (/^#?[0-9a-f]{6}$/i.test(value))
              choose((value.startsWith('#') ? value : '#' + value).toLowerCase())
          }}
          onBlur={() => write(color)}
        />
        <button
          class="white-dab"
          aria-label="Titanium White"
          title="Titanium White"
          onClick={() => choose('#ffffff', false)}
        />
      </div>
      {split ? (
        <div class="swatches secondary-paints">
          {paints.map(([name, c]) => (
            <button aria-label={'Second color · ' + name} title={name} onClick={() => choose(c)}>
              <img src={dab(c)} alt="" />
            </button>
          ))}
        </div>
      ) : (
        <>
          <div class="mini-label">Metallic paints</div>
          <div class="swatches">
            {metals.map(([name, c]) => (
              <button aria-label={name} title={name} onClick={() => choose(c, true)}>
                <span class="metal-dab" style={{ backgroundColor: c }} />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
export const colorName = (c: string) =>
  [...paints, ...metals, ['Titanium White', '#ffffff']].find((p) => p[1] === c)?.[0] ?? c.toUpperCase()
