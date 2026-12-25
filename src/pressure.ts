import { trackpadForce } from '../vmkit/web/controls.ts'
import { clamp, type Tool } from './materials.ts'

// A pen reports its eraser end as button 5 on contact, or as bit 32 of the
// buttons held. The barrel button is 2 and stays with the menu gesture.
export function strokeTool(tool: Tool, e: Pick<PointerEvent, 'pointerType' | 'button' | 'buttons'>): Tool {
  const eraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) !== 0)
  return eraser && tool !== 'pan' ? 'erase' : tool
}

export type PressureMode = 'auto' | 'speed' | 'fixed'
export type PressureSettings = { mode: PressureMode; firmness: number; manual: boolean }
const key = 'drip.pressure.v1'
export const defaultFirmness = 65

export function pressureSettings(): PressureSettings {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Number.isInteger(value?.firmness)) {
      // Upgrade the old speed switch. Keep explicitly steady brushes steady.
      const fixed = value.mode === undefined && value.speed === false
      return {
        mode: fixed || value.mode === 'fixed' ? 'fixed' : value.mode === 'speed' ? 'speed' : 'auto',
        firmness: clamp(value.firmness, 5, 100),
        manual: fixed || value.manual === true,
      }
    }
  } catch {}
  return { mode: 'auto', firmness: defaultFirmness, manual: false }
}
export function savePressure(settings: PressureSettings) {
  try {
    localStorage.setItem(key, JSON.stringify(settings))
  } catch {} // Private browsing can restrict storage. The controls still work.
}

const penKey = 'drip.pen-only.v1'
const offeredKey = 'drip.pen-offered.v1'
export function offeredPenOnly() {
  try { return localStorage.getItem(offeredKey) === 'true' } catch { return false }
}
export function rememberPenOffer() {
  try { localStorage.setItem(offeredKey, 'true') } catch {}
}
export function penOnlySetting() {
  try {
    return localStorage.getItem(penKey) === 'true'
  } catch {
    return false
  }
}
export function savePenOnly(on: boolean) {
  rememberPenOffer()
  try {
    localStorage.setItem(penKey, String(on))
  } catch {}
}

type Motion = Pick<PointerEvent, 'clientX' | 'clientY' | 'timeStamp'> &
  Partial<Pick<PointerEvent, 'pointerType' | 'width' | 'height'>>
const distance = (a: Motion, b: Motion) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)

// Learn the user's range in screen coordinates. A browser may always send
// 1 × 1, or even a plausible but constant ellipse. Wait for real variation
// within one touch before using size, then remember it across strokes.
export class FingerRange {
  private low = Infinity
  private high = 0

  level(size: number, start?: number) {
    if (!size) return
    // A down event alone may be the start of a pinch. Read the previous
    // calibration without training on a resting thumb.
    if (start) {
      if (!this.high) {
        if (Math.abs(size - start) < Math.max(1, start * 0.07)) return
        this.low = this.high = start
      }
      this.low = Math.min(this.low, size)
      this.high = Math.max(this.high, size)
    }
    if (!this.high) return
    const mid = (this.high + this.low) / 2
    // A single step on a quantized screen should never swing the brush
    // between its full width and its tip.
    return clamp(0.5 + (size - mid) / Math.max(mid * 0.45, this.high - this.low))
  }
}

function diameter({ pointerType, width = 0, height = 0 }: Motion) {
  if (pointerType !== 'touch' || width <= 1 || height <= 1) return 0
  const size = Math.sqrt(width * height)
  return Number.isFinite(size) ? size : 0
}

// Screen pixels per millisecond. Give normal drawing a wide, steady
// range around Firmness, easing into the slow press and fast flick.
const slow = 0.36, flick = 0.9, fullTaper = 1.6
function ease(t: number) {
  const x = clamp(t)
  return x * x * (3 - 2 * x)
}

// Measure before zoom and the pulled string. All inputs end up in the same
// pressure channel, so replays don't depend on this device or its calibration.
export class BrushPressure {
  value: number
  source: 'Speed' | 'Fixed' | 'Finger size' | 'Force Touch' | 'Manual'
  size = 0
  private initial: Motion
  private last: Motion
  private settings: PressureSettings
  private range: FingerRange
  private initialSize = 0
  private speed = slow
  private moved = false
  private anchor?: number
  private forceTime?: number

  constructor(start: Motion, settings: PressureSettings, range: FingerRange, force?: number | null) {
    this.initial = this.last = start
    this.settings = settings
    this.range = range
    this.value = settings.firmness / 100
    this.source = settings.mode === 'fixed' ? 'Fixed' : 'Speed'
    if (settings.mode === 'auto') {
      this.initialSize = this.size = diameter(start)
      const level = range.level(this.size)
      if (level !== undefined) {
        this.source = 'Finger size'
        this.value = this.response(level)
      }
      // null is a pressure-capable Mac click waiting for its first sample.
      // A tap-to-drag that never produces one can still use speed.
      if (force === null && start.pointerType === 'mouse') this.value = 0.05
      else if (typeof force === 'number') this.press(force, start.timeStamp)
    }
  }

  // Firmness sets the midpoint while keeping both extremes reachable.
  private response(level: number) {
    const base = this.settings.firmness / 100
    return level < 0.5 ? 0.05 + (base - 0.05) * 2 * level : base + (1 - base) * (2 * level - 1)
  }

  // AppKit and Safari send force separately from movement, even at rest.
  // Only an actual trackpad event can select this source. A mouse pointer's
  // ordinary pressure field is often a constant 0.5.
  press(force: number, time: number) {
    if (
      this.settings.mode !== 'auto' ||
      this.initial.pointerType !== 'mouse' ||
      this.source === 'Manual' ||
      !Number.isFinite(force) ||
      force < 0 || force > 1
    ) return
    const dt = this.forceTime === undefined ? 100 : clamp(time - this.forceTime, 1, 100)
    this.forceTime = time
    this.source = 'Force Touch'
    this.value += (this.response(force) - this.value) * (1 - Math.exp(-dt / 9))
    return this.value
  }

  established(time: number) {
    return this.moved || time - this.initial.timeStamp >= 230
  }

  // A resting first finger can wait indefinitely for its partner. Keep
  // an intentional stroke when the artist begins navigating midway.
  get hasPath() {
    return this.moved
  }

  beginAdjustment() {
    this.anchor = this.value
  }

  adjust(delta: number) {
    if (!delta && this.source !== 'Manual') return this.value
    this.anchor ??= this.value
    this.source = 'Manual'
    this.value = clamp(this.anchor + delta, 0.05)
    return this.value
  }

  sample(next: Motion, event = next) {
    const dt = clamp(next.timeStamp - this.last.timeStamp, 1, 120)
    const ds = distance(next, this.last)
    this.last = next
    this.moved ||= distance(this.initial, next) >= 7
    if (this.source === 'Fixed' || this.source === 'Manual' || this.source === 'Force Touch') return this.value
    if (this.settings.mode === 'auto' && this.initial.pointerType === 'touch') {
      // Some browsers omit dimensions on intermediate coalesced points.
      this.size = diameter(next) || (next !== event ? diameter(event) : 0)
      this.initialSize ||= this.size
      const level = this.range.level(this.size, this.initialSize)
      if (level !== undefined) {
        this.source = 'Finger size'
        this.value += (this.response(level) - this.value) * (1 - Math.exp(-dt / 24))
      }
      // Hold through an occasional missing contact. Allow a few samples
      // to detect size before introducing speed on an unknown screen.
      if (this.source === 'Finger size' || (this.size && next.timeStamp - this.initial.timeStamp < 50))
        return this.value
    }
    if (ds) {
      this.speed += (Math.min(2.5, ds / dt) - this.speed) * (1 - Math.exp(-dt / 24))
      const base = this.settings.firmness / 100
      const target = base + 0.92 * (1 - base) * ease(1 - this.speed / slow)
        - (base - 0.05) * ease((this.speed - flick) / (fullTaper - flick))
      this.value += (target - this.value) * (1 - Math.exp(-dt / 18))
    }
    return this.value
  }
}

export function tabletSample() {
  const native = window.dripPressure
  return native && performance.now() - native[1] < 75 ? native : undefined
}

// Safari announces a pressure-capable click just before mouse down. Limit
// that hint to the next press on the same drawing surface.
const forceBegins = new WeakMap<EventTarget, number>()
function safariForce() {
  return !window.webkit?.messageHandlers?.save && 'webkitForce' in MouseEvent.prototype
}

export function pressureStart(e: PointerEvent, mode: PressureMode) {
  // Cancelling pointerdown suppresses the mouse events carrying webkitForce.
  // In Safari Auto mode we cancel mousedown instead.
  if (mode !== 'auto' || e.pointerType !== 'mouse' || e.button !== 0 || !safariForce()) {
    e.preventDefault()
    return window.dripForce
  }
  if (!e.currentTarget) return
  const began = forceBegins.get(e.currentTarget)
  forceBegins.delete(e.currentTarget)
  if (began !== undefined && performance.now() - began < 150) return null
}

// The Mac app supplies the normalized single-stage AppKit stream instead.
export function listenForForce(el: HTMLElement, apply: (value: number, time: number) => void) {
  const native = (e: Event) => apply((e as CustomEvent<number>).detail, e.timeStamp)
  const controller = new AbortController()
  const options = { signal: controller.signal }
  window.addEventListener('drip-force', native, options)
  if (safariForce()) {
    const {
      WEBKIT_FORCE_AT_MOUSE_DOWN: click = 1,
      WEBKIT_FORCE_AT_FORCE_MOUSE_DOWN: deep = 2,
    } = MouseEvent as typeof MouseEvent & {
      WEBKIT_FORCE_AT_MOUSE_DOWN?: number
      WEBKIT_FORCE_AT_FORCE_MOUSE_DOWN?: number
    }
    el.addEventListener('webkitmouseforcewillbegin', e => {
      e.preventDefault() // Suppress Look Up on the drawing surface.
      forceBegins.set(el, performance.now())
    }, options)
    // A late announcement must not prime the next click.
    const reset = () => forceBegins.delete(el)
    el.addEventListener('pointerup', reset, options)
    el.addEventListener('pointercancel', reset, options)
    let changedAt: number | undefined
    let changedForce: number | undefined
    const change = (e: Event) => {
      const mouse = e as MouseEvent & { webkitForce: number }
      const raw = mouse.webkitForce
      // WebKit can report zero while leaving a deep click, even when the
      // finger is still pressing. Wait for the next in-range reading.
      if (raw < click) return
      // Ordinary clicks can report exactly the click threshold. Only a
      // dedicated force event can identify that as real light pressure.
      if (e.type === 'mousedown' || e.type === 'mousemove') {
        if (!(mouse.buttons & 1) || raw <= click) return
      } else if (e.type === 'webkitmouseforcechanged') {
        changedAt = e.timeStamp
        changedForce = raw
      } else if (changedAt === e.timeStamp && changedForce === raw) {
        // A force down/up may repeat the same sample. Smooth it only once.
        return
      }
      const value = trackpadForce(raw, click, deep)
      if (value !== undefined) apply(value, e.timeStamp)
    }
    el.addEventListener('mousedown', e => {
      if (e.button !== 0) return
      e.preventDefault()
      change(e)
    }, options)
    // WebKit checks for listeners separately at both force-click transitions.
    for (const type of ['webkitmouseforcechanged', 'webkitmouseforcedown', 'webkitmouseforceup', 'mousemove'])
      window.addEventListener(type, change, options)
  }
  return () => {
    controller.abort()
    forceBegins.delete(el)
  }
}
