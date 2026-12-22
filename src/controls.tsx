import { h } from 'preact'
import type { ComponentChildren, JSX } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Check, ChevronDown, ChevronLeft, X } from 'lucide'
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
  active,
  children,
  onClick,
  disabled = false,
  className = '',
  size = 19,
  shortcut,
  expanded,
}: {
  icon?: IconNode
  label: string
  active?: boolean
  children?: ComponentChildren
  onClick?: (e: MouseEvent) => void
  disabled?: boolean
  className?: string
  size?: number
  shortcut?: string
  expanded?: boolean
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      aria-expanded={expanded}
      title={label + (shortcut ? '  ·  ' + shortcut : '')}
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
  cubic, hue, onReset, set,
}: RangeProps) {
  const box = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const returnFocus = useRef(false)
  const drag = useRef<{ id: number; start: number; touchY?: number; bounds: DOMRect; moved: boolean }>()
  const [editing, edit] = useState(false)
  const [tap, preview] = useState<{ x: number; n: number }>()
  const shown = tap?.n ?? value
  const fraction = clamp((shown - min) / (max - min))
  const suffix = unit === 'px' ? ' px' : unit
  const scale = 1 / step
  const round = (n: number) => Math.round(clamp(n, min, max) * scale) / scale
  function position(x: number, bounds: DOMRect) {
    const t = clamp((x - bounds.left) / bounds.width)
    return round(min + (max - min) * (cubic ? t ** 3 : t))
  }
  function reset() {
    drag.current = undefined
    preview(undefined)
    if (onReset) onReset()
    else set(defaultValue)
  }

  // A second click mustn't briefly rinse a loaded brush, steer a wet wash
  // or write an undo entry. Show the tap immediately, flush it before any
  // other action, and bypass the wait entirely for drags and keyboard input.
  useLayoutEffect(() => {
    if (!tap) return
    const apply = () => {
      preview(undefined)
      if (tap.n !== value) set(tap.n)
    }
    function outside(e: PointerEvent) {
      if (!box.current?.contains(e.target as Node)) apply()
    }
    const id = window.setTimeout(apply, 300)
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', apply, true)
    return () => {
      window.clearTimeout(id)
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', apply, true)
    }
  }, [tap])

  useLayoutEffect(() => {
    if (!editing) {
      if (returnFocus.current) box.current?.querySelector('input')?.focus({ preventScroll: true })
      returnFocus.current = false
      return
    }
    const el = field.current!
    el.focus()
    el.select()
    // The canvas and panel backdrop prevent the normal focus change.
    const outside = (e: PointerEvent) => { if (e.target !== el) el.blur() }
    window.addEventListener('pointerdown', outside, true)
    return () => window.removeEventListener('pointerdown', outside, true)
  }, [editing])
  function typeValue() {
    drag.current = undefined
    preview(undefined)
    edit(true)
  }
  function commit(el: HTMLInputElement) {
    const text = el.value.trim().replace(',', '.')
    const n = Number(text)
    if (text && Number.isFinite(n) && round(n) !== value) set(round(n))
    edit(false)
  }
  function down(e: JSX.TargetedPointerEvent<HTMLDivElement>) {
    if (editing || drag.current || e.button !== 0 || (e.ctrlKey && e.pointerType === 'mouse')) return
    e.preventDefault()
    // A second press while the first tap waits is a double tap, so neither
    // tap applies. On the number it types a value, elsewhere it resets.
    if (tap && Math.abs(tap.x - e.clientX) <= (e.pointerType === 'mouse' ? 8 : 16)) {
      const number = box.current!.querySelector('output')!.getBoundingClientRect()
      if (e.clientX >= number.left - 12) typeValue()
      else reset()
      return
    }
    if (tap) preview(undefined)
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = {
      id: e.pointerId, start: e.clientX, touchY: e.pointerType === 'touch' ? e.clientY : undefined,
      bounds: e.currentTarget.getBoundingClientRect(), moved: false,
    }
  }
  function scrub(e: JSX.TargetedPointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = Math.abs(e.clientX - d.start)
    if (!d.moved && d.touchY !== undefined) {
      // Let vertical swipes scroll the drawer, even before the browser
      // cancels this pointer. A tap still sets the value on release.
      const dy = Math.abs(e.clientY - d.touchY)
      if (dy >= 8 && dy > dx) {
        drag.current = undefined
        return
      }
      d.moved = dx >= 8
    } else if (dx > 2) d.moved = true
    const n = position(e.clientX, d.bounds)
    if (d.moved) {
      preview(undefined)
      if (n !== value) set(n)
    } else if (e.type === 'pointerup') {
      preview({ x: e.clientX, n })
    }
    if (e.type === 'pointerup') drag.current = undefined
  }
  const display = shown + suffix
  return (
    <div
      ref={box}
      class={'range' + (hue ? ' hue' : '')}
      style={{ '--value': (cubic ? Math.cbrt(fraction) : fraction) * 100 + '%' }}
      title={editing ? undefined : 'Drag to adjust · Double-click the number to type · Double-click elsewhere or right-click to reset (' + defaultValue + suffix + ')'}
      onPointerDown={down}
      onPointerMove={scrub}
      onPointerUp={scrub}
      onPointerCancel={(e) => { if (drag.current?.id === e.pointerId) drag.current = undefined }}
      onLostPointerCapture={(e) => { if (drag.current?.id === e.pointerId) drag.current = undefined }}
      onContextMenu={(e) => {
        if (editing) return
        e.preventDefault()
        reset()
      }}
    >
      <span>{label}</span>
      {editing ? (
        <input
          ref={field}
          type="text"
          inputMode={min < 0 ? 'text' : step < 1 ? 'decimal' : 'numeric'}
          aria-label={label}
          defaultValue={String(value)}
          onBlur={(e) => commit(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== 'Escape') return
            e.stopPropagation()
            e.preventDefault()
            returnFocus.current = true
            if (e.key === 'Escape') e.currentTarget.value = String(value)
            e.currentTarget.blur()
          }}
        />
      ) : (
        <>
          <output aria-hidden="true">{(!tap && valueText) || display}</output>
          <input
            type="range"
            min={min}
            max={max}
            step={step}
            value={shown}
            aria-label={label}
            aria-valuetext={(!tap && valueText) || display}
            onInput={(e) => set(e.currentTarget.valueAsNumber)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === 'F2') typeValue()
              else if (e.key === 'Delete' || e.key === 'Backspace') reset()
              else return
              e.preventDefault()
            }}
          />
        </>
      )}
    </div>
  )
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
// A panel that replaces another (New from the painting menu, Back to brush
// settings) takes over its opener. Focus returns there when none replaces it.
let handoff: Element | null | undefined

export function Panel({
  open,
  title,
  close,
  back,
  children,
  modal = false,
}: {
  open: Open
  title?: string
  close: () => void
  back?: () => void
  children: ComponentChildren
  modal?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    function place() {
      const a = open.anchor,
        w = el.offsetWidth,
        h = el.offsetHeight
      let x = a.x + a.width / 2 - w / 2,
        y = a.bottom + 10
      if (open.id === 'file' || open.id === 'examples') x = a.left
      const portrait = matchMedia('(orientation: portrait) and (min-width: 651px) and (min-height: 928px)')
      if ((open.id === 'split' || open.id === 'color') && portrait.matches) {
        const palette = document.querySelector('.palette')!.getBoundingClientRect()
        x = palette.left - w - 10
        y = innerHeight - 14 - h
      } else if (a.top > 80 && a.right > innerWidth - 300 && innerWidth >= 800) {
        x = innerWidth - parseInt(getComputedStyle(document.body).getPropertyValue('--inspector')) - 40
        x -= w
        y = a.y + a.height / 2 - h / 2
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
    // A text field would take ⌘Z from a popover that leaves Undo working.
    const first = keyed
      ? el.querySelector<HTMLElement>('.item[aria-current="true"]') ??
        tabbable(el).find((c) => !c.closest('.panel-heading') && (modal || !c.matches('input:not([type=range]),select,textarea')))
      : undefined
    ;(el.querySelector<HTMLElement>('[autofocus]') ?? first ?? el).focus({ preventScroll: true })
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
      const inside = !at || at === document.body || el.contains(at)
      handoff = opener
      queueMicrotask(() => {
        if (handoff !== opener) return
        handoff = undefined
        if (!inside || !(opener instanceof HTMLElement)) return
        opener.focus({ preventScroll: true })
        // Escape also folds away the small screen's paint controls, hiding
        // an opener inside them. Their button stands in for it.
        if (document.activeElement !== opener)
          document.querySelector<HTMLElement>('.inspector-trigger')?.focus({ preventScroll: true })
      })
    }
  }, [])
  return (
    <>
      <div
        class={'dismiss' + (modal ? ' dim' : '')}
        onPointerDown={(e) => {
          e.preventDefault()
          close()
        }}
      />
      <div
        ref={ref}
        class={'panel panel-' + open.id}
        role="dialog"
        aria-modal={modal || undefined}
        aria-label={title ?? names[open.id] ?? open.id}
        tabIndex={-1}
      >
        {title && (
          <div class="panel-heading">
            {back && <Btn label="Back to brush settings" icon={ChevronLeft} size={17} onClick={back} />}
            <h2>{title}</h2>
            <Btn label="Close" icon={X} size={17} onClick={close} />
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
