import { createSlider } from '../vmkit/web/slider.ts'
import { h } from 'preact'
import type { ComponentChildren, JSX } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Check, ChevronDown, X } from 'lucide'
import type { IconNode } from 'lucide'
import { clamp, defaultTiltDegrees, type Vec } from './materials.ts'
import { tiltDegrees, tiltFromHandle, tiltHandle, withTilt } from './tilt.ts'

export function Icon({ i, size = 19, weight = 1.8 }: { i: IconNode; size?: number; weight?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={weight}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {i.map(([tag, attrs]) => h(tag, attrs))}
    </svg>
  )
}
export const Chevron = () => <Icon i={ChevronDown} size={14} weight={2.2} />
export function Btn({
  icon,
  label,
  hint,
  tooltip,
  active,
  children,
  onClick,
  disabled = false,
  className = '',
  size = 19,
  shortcut,
  expanded,
  controls,
}: {
  icon?: IconNode
  label: string
  hint?: string
  tooltip?: boolean
  active?: boolean
  children?: ComponentChildren
  onClick?: (e: MouseEvent) => void
  disabled?: boolean
  className?: string
  size?: number
  shortcut?: string
  expanded?: boolean
  controls?: string
}) {
  const title = (hint ?? label) + (shortcut ? '  ·  ' + shortcut : '')
  return (
    <button
      type="button"
      aria-label={label}
      aria-description={hint}
      aria-pressed={active}
      aria-expanded={expanded}
      aria-controls={controls}
      title={tooltip ? undefined : title}
      data-tip={tooltip ? title : undefined}
      disabled={disabled}
      onClick={onClick}
      class={'btn ' + className + (active ? ' active' : '')}
    >
      {icon && <Icon i={icon} size={size} />} {children}
    </button>
  )
}
type RangeProps = {
  label: string
  hint?: string
  value: number | undefined
  valueText?: string
  unit?: string
  min?: number
  max?: number
  step?: number
  cubic?: boolean
  hue?: boolean
  defaultValue: number
  onReset?: () => void
  set: (n: number) => void
}

export function Range({
  label, defaultValue, value = defaultValue, valueText, unit = '%', min = 0, max = 100, step = 1,
  cubic, hue, onReset, set, hint,
}: RangeProps) {
  const box = useRef<HTMLDivElement>(null)
  const slider = useRef<ReturnType<typeof createSlider>>()
  useLayoutEffect(() => {
    const suffix = unit === 'px' ? ' px' : unit
    const options = {
      label, value, min, max, step, defaultValue, onReset, set, unit,
      curve: cubic ? 'cubic' as const : 'linear' as const,
      format: (n: number) => (n === value && valueText) || n + suffix,
    }
    if (slider.current) slider.current.update(options)
    else slider.current = createSlider(options, box.current!)
  })
  useLayoutEffect(() => () => {
    slider.current?.destroy()
    slider.current = undefined
  }, [])
  return <div ref={box} title={hint} class={'vm-slider range' + (hue ? ' hue' : '')} />
}
export function Switch({
  icon,
  label,
  value,
  set,
}: {
  icon?: IconNode
  label: string
  value: boolean
  set: (on: boolean) => void
}) {
  return (
    <button class="toggle" role="switch" aria-checked={value} onClick={() => set(!value)}>
      {icon && <Icon i={icon} size={17} />}
      {label}
      <span />
    </button>
  )
}
export function Choice<T extends string>({
  options,
  value,
  set,
  label,
}: {
  options: [T, string][]
  value: T
  set: (v: T) => void
  label: string
}) {
  return (
    <div class="segments" role="group" aria-label={label}>
      {options.map(([v, t]) => (
        <button type="button" aria-pressed={value === v} onClick={() => set(v)}>
          {t}
        </button>
      ))}
    </div>
  )
}
export type Popup =
  | 'file'
  | 'new'
  | 'replace'
  | 'gallery'
  | 'brush'
  | 'tuning'
  | 'oilHelp'
  | 'pigment'
  | 'pressure'
  | 'paper'
  | 'time'
  | 'tilt'
  | 'light'
  | 'layers'
  | 'color'
  | 'split'
  | 'export'
  | 'share'
  | 'reference'
  | 'replay'
  | 'help'
  | 'rename'
  | 'examples'
export type Open = { id: Popup; anchor: DOMRect; opener?: Element | null }
export type Show = (id: Popup) => (e: MouseEvent) => void

// A panel opened from the keyboard focuses its first control. One opened by
// a tap or click focuses the panel itself, so Space can't press a control
// the artist never chose and no on-screen keyboard appears.
let keyed = false
addEventListener('keydown', () => { keyed = true }, true)
addEventListener('pointerdown', () => { keyed = false }, true)
const tabbable = (root: Element) =>
  [...root.querySelectorAll<HTMLElement>('button, input, select, textarea, [href], [tabindex]')].filter(
    (el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0,
  )
const names: Partial<Record<Popup, string>> = { file: 'Painting menu' }
// A panel that replaces another (New from the painting menu) takes over
// its opener. Focus returns there when none replaces it.
let handoff: Element | null | undefined

export function Panel({
  open,
  title,
  close,
  children,
  modal = false,
}: {
  open: Open
  title?: string
  close: () => void
  children: ComponentChildren
  modal?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    const palette = el.closest('.palette')
    if (palette) {
      // The drawer can stay open through a change of orientation.
      const reveal = () => {
        if (getComputedStyle(el).position === 'static') el.scrollIntoView({ block: 'nearest' })
        palette.querySelector('.swatches')?.scrollIntoView({ block: 'nearest' })
      }
      reveal()
      window.addEventListener('resize', reveal)
      return () => window.removeEventListener('resize', reveal)
    }
    // Align Oil Tips to the first pair. Swapping sample sizes should not
    // move the tabs away from the pointer. Still clamp to the actual height.
    const tipsHeight = open.id === 'oilHelp' ? el.offsetHeight : undefined
    function place() {
      const a = open.id === 'pigment' && open.opener?.isConnected ? open.opener.getBoundingClientRect() : open.anchor,
        w = el.offsetWidth,
        h = el.offsetHeight
      let x = a.x + a.width / 2 - w / 2,
        y = a.bottom + 10
      if (open.id === 'file' || open.id === 'examples') x = a.left
      const portrait = matchMedia('(orientation: portrait) and (min-width: 651px) and (min-height: 928px)')
      if (portrait.matches && (open.id === 'pigment' || open.id === 'split' || open.id === 'color')) {
        const palette = document.querySelector('.palette')!.getBoundingClientRect()
        const above = open.id === 'pigment'
        x = above ? palette.left + (palette.width - w) / 2 : palette.left - w - 10
        y = above ? palette.top - h - 10 : innerHeight - 14 - h
      } else if (a.top > 80 && a.right > innerWidth - 300 && innerWidth >= 800) {
        x = innerWidth - parseInt(getComputedStyle(document.body).getPropertyValue('--inspector')) - 40
        x -= w
        y = a.y + a.height / 2 - (tipsHeight ?? h) / 2
      } else if (y + h > innerHeight - 10) y = a.top - h - 10
      if (modal) {
        x = (innerWidth - w) / 2
        y = (innerHeight - h) / 2
      }
      el.style.setProperty('--panel-x', clamp(x, 10, innerWidth - w - 10) + 'px')
      el.style.setProperty('--panel-y', clamp(y, 10, innerHeight - h - 10) + 'px')
    }
    const resize = new ResizeObserver(place)
    resize.observe(el)
    window.addEventListener('resize', place)
    place()
    return () => {
      resize.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [open, modal])
  useLayoutEffect(() => {
    const el = ref.current!
    const opener = open.opener ?? handoff ?? document.activeElement
    handoff = undefined
    const colors = open.id === 'pigment' && opener?.closest('.palette')?.querySelector('.swatches')
    const swatch = colors && (colors.querySelector('button[aria-pressed=true]') ?? colors.querySelector('button'))
    // A text field would take ⌘Z from a popover that leaves Undo working.
    const first = keyed
      ? el.querySelector<HTMLElement>('.item[aria-current="true"]') ??
        tabbable(el).find((c) => !c.closest('.panel-heading') && (modal || !c.matches('input:not([type=range]),select,textarea')))
      : undefined
    if (keyed && swatch instanceof HTMLElement) swatch.focus()
    else (el.querySelector<HTMLElement>('[autofocus]') ?? first ?? el).focus({ preventScroll: true })
    // The notices sit above the dimmed page, so Tab can start outside.
    function trap(e: KeyboardEvent) {
      if (e.key !== 'Tab') return
      const items = tabbable(el),
        at = document.activeElement
      const head = items[0] ?? el,
        tail = items.at(-1) ?? el
      let to: HTMLElement | undefined
      if (!el.contains(at)) to = e.shiftKey ? tail : head
      else if (e.shiftKey && (at === head || at === el)) to = tail
      else if (!e.shiftKey && at === tail) to = head
      if (!to) return
      e.preventDefault()
      to.focus({ preventScroll: true })
    }
    if (modal) document.addEventListener('keydown', trap)
    return () => {
      document.removeEventListener('keydown', trap)
      const at = document.activeElement
      const inside = !at || at === document.body || el.contains(at) || (keyed && colors && colors.contains(at))
      handoff = opener
      queueMicrotask(() => {
        if (handoff !== opener) return
        handoff = undefined
        if (!inside || !(opener instanceof HTMLElement)) return
        opener.focus({ preventScroll: !(keyed && colors) })
        // Escape also folds away the small screen's paint controls, hiding
        // an opener inside them. Their button stands in for it.
        if (document.activeElement !== opener)
          document.querySelector<HTMLElement>('.inspector-trigger')?.focus({ preventScroll: true })
      })
    }
  }, [])
  return (
    <>
      {modal && <div
        class="dismiss dim"
        onPointerDown={(e) => {
          e.preventDefault()
          close()
        }}
      />}
      <div
        ref={ref}
        id={'panel-' + open.id}
        class={'panel panel-' + open.id}
        role={open.id === 'pigment' ? 'region' : 'dialog'}
        aria-modal={modal || undefined}
        aria-label={title ?? names[open.id] ?? open.id}
        tabIndex={-1}
      >
        {title && (
          <div class="panel-heading">
            <h2>{title}</h2>
            <Btn label={open.id === 'pigment' ? 'Close next stroke comparison' : 'Close'} icon={X} size={17} onClick={close} />
          </div>
        )}
        {children}
      </div>
    </>
  )
}
export function Item({
  children,
  icon,
  onClick,
  selected,
  disabled,
  shortcut,
}: {
  children: ComponentChildren
  icon?: IconNode
  onClick: () => void
  selected?: boolean
  disabled?: boolean
  shortcut?: string
}) {
  return (
    <button class="item" onClick={onClick} disabled={disabled} aria-current={selected}>
      {icon && <Icon i={icon} size={17} />}
      {children}
      {selected && <Icon i={Check} size={17} />}
      {shortcut && <small>{shortcut}</small>}
    </button>
  )
}

export function Dial({
  label,
  value,
  set,
  light = false,
}: {
  label: string
  value: Vec
  set: (v: Vec) => void
  light?: boolean
}) {
  const direction = useRef(value)
  if (value.x || value.y) direction.current = value
  function move(e: JSX.TargetedPointerEvent<HTMLDivElement>) {
    const bounds = e.currentTarget.getBoundingClientRect()
    const x = (2 * (e.clientX - bounds.left)) / bounds.width - 1,
      y = (2 * (e.clientY - bounds.top)) / bounds.height - 1
    if (!light) return set(tiltFromHandle(x / 0.92, y / 0.92))
    const d = Math.hypot(x, y),
      s = 1 / Math.max(d, 1)
    set(d < 0.05 ? { x: 0, y: 0 } : { x: s * x, y: s * y })
  }
  // Arrow keys move the handle the way they point, Shift in larger steps.
  function key(e: JSX.TargetedKeyboardEvent<HTMLDivElement>) {
    const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0,
      dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0
    // Like right-click, Delete returns the tilt to a new canvas's.
    const reset = !light && (e.key === 'Delete' || e.key === 'Backspace')
    if (!dx && !dy && !reset) return
    e.preventDefault()
    if (reset) return set({ x: 0, y: defaultTiltDegrees / 90 })
    const step = e.shiftKey ? 0.2 : 0.05
    if (light) {
      const x = value.x + dx * step,
        y = value.y + dy * step,
        d = Math.max(1, Math.hypot(x, y))
      return set({ x: Math.round((x / d) * 1000) / 1000, y: Math.round((y / d) * 1000) / 1000 })
    }
    // Tilt keeps 0.1° steps, so a short step near level would never leave it.
    const h = tiltHandle(value)
    for (let s = step; s < 4; s *= 2) {
      const next = tiltFromHandle(h.x + dx * s, h.y + dy * s)
      if (next.x !== value.x || next.y !== value.y) return set(next)
    }
  }
  const handle = light ? value : tiltHandle(value)
  const pos = { left: 50 + handle.x * 46 + '%', top: 50 + handle.y * 46 + '%' }
  const sides = ['right', 'lower right', 'bottom', 'lower left', 'left', 'upper left', 'top', 'upper right']
  const side = sides[(Math.round(Math.atan2(value.y, value.x) / (Math.PI / 4)) + 8) % 8]
  const elevation = Math.round(90 - Math.hypot(value.x, value.y) * 90),
    degrees = tiltDegrees(value)
  return (
    <div class="dial-box">
      <div
        class={'dial' + (light ? ' lamp' : '')}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={90}
        aria-valuenow={light ? elevation : degrees}
        aria-valuetext={
          light
            ? elevation === 90 ? 'Overhead, 90° elevation' : 'From the ' + side + ', ' + elevation + '° elevation'
            : degrees ? degrees + '°, running toward the ' + side : 'Level'
        }
        onKeyDown={key}
        style={
          light
            ? {
                background:
                  'radial-gradient(circle at ' +
                  pos.left +
                  ' ' +
                  pos.top +
                  ', #fff9dd, #f7d59e 13%, #b8b4ac 45%, #525868)',
              }
            : {}
        }
        onPointerDown={(e) => {
          if (e.button !== 0 || e.ctrlKey) return
          e.currentTarget.setPointerCapture(e.pointerId)
          move(e)
        }}
        onContextMenu={(e) => {
          if (light) return
          e.preventDefault()
          set({ x: 0, y: defaultTiltDegrees / 90 })
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e)
        }}
      >
        {!light && (
          <svg viewBox="0 0 100 100" aria-hidden="true">
            <path d="M0 50H100M50 0V100" stroke="#ccc" stroke-width=".7" />
            <circle cx="50" cy="50" r="25" fill="none" stroke="#ddd" stroke-width=".7" />
            <line x1="50" y1="50" x2={pos.left} y2={pos.top} stroke="var(--blue)" stroke-width="2" />
          </svg>
        )}
        <b style={pos} />
      </div>
      {light ? (
        <div>
          <strong>{Math.round(90 - Math.hypot(value.x, value.y) * 90)}°</strong>
          <p>Elevation</p>
          <small>Drag to adjust</small>
        </div>
      ) : (
        <div class="tilt-angle">
          <Range
            label="Tilt"
            unit="°"
            max={90}
            step={0.1}
            cubic
            value={tiltDegrees(value)}
            defaultValue={defaultTiltDegrees}
            set={(degrees) => set(withTilt(direction.current, degrees))}
          />
          <button class="secondary" onClick={() => set({ x: 0, y: 0 })}>Level canvas</button>
        </div>
      )}
    </div>
  )
}

export function TextField({
  text,
  apply,
  label = 'Painting name',
}: {
  text: string
  apply: (v: string) => void
  label?: string
}) {
  const [v, set] = useState(text)
  return (
    <form
      class="text-row"
      onSubmit={(e) => {
        e.preventDefault()
        if (v.trim()) apply(v.trim())
      }}
    >
      <input
        type="text"
        value={v}
        aria-label={label}
        maxLength={64}
        onInput={(e) => set(e.currentTarget.value)}
        autoFocus
      />
      <button class="primary" disabled={!v.trim()}>
        Save
      </button>
    </form>
  )
}
