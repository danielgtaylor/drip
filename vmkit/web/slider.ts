import { beginGesture, dragPointer, fineTravel, parameter, position, touchAxis, type Curve } from './controls.ts'

export interface SliderOptions {
  label: string
  caption?: string
  min: number
  max: number
  step?: number
  curve?: Curve
  value: number
  defaultValue: number
  format?: (value: number) => string
  // Convert model units to the number people see and back, e.g. 0.55 ↔ 55%.
  unit?: string | ((value: number) => string)
  entry?: {
    show: (value: number) => number
    read: (n: number, unit: string) => number
    parse?: (text: string) => number | undefined
  }
  disabled?: boolean
  customContext?: boolean
  // Some commits change a mode even when the displayed number stays the same.
  commitSame?: () => boolean
  snap?: (value: number) => number
  before?: () => void
  set: (value: number) => void
  onReset?: () => void
  hint?: string
}

export function sliderValue(o: SliderOptions, value: number) {
  const step = o.step ?? 1
  const n = o.min + Math.round((value - o.min) / step) * step
  return Math.max(o.min, Math.min(o.max, Number(n.toFixed(10))))
}

// Accept the displayed suffix, a decimal comma and equivalent time units.
// Never strip arbitrary trailing characters or turn an empty field into zero.
export function parseSliderValue(text: string, unit: string, entry?: SliderOptions['entry']) {
  const normalized = text.trim().replace(',', '.')
  const special = entry?.parse?.(normalized)
  if (special !== undefined) return special
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(.*)$/.exec(normalized)
  if (!match) return
  const suffix = match[2].toLowerCase()
  let n = Number(match[1])
  if (suffix && suffix !== unit.toLowerCase()) {
    if (unit === 'ms' && suffix === 's') n *= 1000
    else if (unit === 's' && suffix === 'ms') n /= 1000
    else return
  }
  const value = entry ? entry.read(n, unit) : n
  if (Number.isFinite(value)) return value
}

// One native range for keyboard/assistive input. The visible track, caption and
// readout share its entire hit area. A text field exists only during entry.
export function createSlider(options: SliderOptions, root = document.createElement('div')) {
  let o = options
  const caption = document.createElement('span')
  caption.className = 'vm-caption'
  const output = document.createElement('output')
  output.setAttribute('aria-hidden', 'true')
  const input = document.createElement('input')
  input.type = 'range'
  root.classList.add('vm-slider')
  root.append(caption, output, input)
  const suffix = document.createElement('span')
  suffix.className = 'vm-unit'
  const listeners = new AbortController()
  let editor: HTMLInputElement | undefined
  let tap: { x: number; value: number; cancel: () => void } | undefined
  let dragging = false
  let pointerType = ''
  let interrupted = false
  let dirty = false
  let key = ''
  let begin = beginGesture(o.before)
  const format = (n: number) => o.format?.(n) ?? String(n)

  function paint(value: number) {
    const percent = position(value, o.min, o.max, o.curve) * 100 + '%'
    if (root.style.getPropertyValue('--value') !== percent) root.style.setProperty('--value', percent)
    const text = format(value)
    if (output.textContent !== text) {
      output.textContent = text
      input.setAttribute('aria-valuetext', text)
    }
    if (input.valueAsNumber !== value) input.value = String(value)
  }
  function update(next: SliderOptions) {
    if (next.disabled || o.label !== next.label || o.min !== next.min || o.max !== next.max) {
      tap?.cancel()
      close(false)
    }
    o = next
    // A synthesizer can render repeatedly while playing. Don't rewrite the
    // DOM or trigger another assistive announcement for unchanged parameters.
    const name = o.caption ?? o.label
    if (caption.textContent !== name) caption.textContent = name
    if (input.disabled !== !!o.disabled) input.disabled = !!o.disabled
    if (input.min !== String(o.min)) input.min = String(o.min)
    if (input.max !== String(o.max)) input.max = String(o.max)
    if (input.step !== String(o.step ?? 1)) input.step = String(o.step ?? 1)
    if (input.getAttribute('aria-label') !== o.label) input.setAttribute('aria-label', o.label)
    const reset = 'Double-click the track' + (o.customContext ? '' : ' or right-click') +
      ' to reset (' + format(o.defaultValue) + ')'
    const help = (o.hint ? o.hint + ' · ' : '') + 'Drag to adjust · Tap the number or press Enter to type · ' + reset
    if (root.title !== help) {
      root.title = help
      input.setAttribute('aria-description', help)
    }
    paint(tap?.value ?? o.value)
  }
  function refresh(value: number) {
    o = { ...o, value }
    paint(tap?.value ?? value)
  }

  function changed() {
    if (input.disabled) return paint(o.value)
    const n = input.valueAsNumber
    if (n === o.value && !o.commitSame?.()) return
    begin()
    dirty = true
    refresh(n)
    o.set(n)
  }
  function write(value: number) {
    const n = sliderValue(o, value)
    if (input.disabled || (n === o.value && !o.commitSame?.())) return paint(o.value)
    input.value = String(n)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  function finish() {
    if (dirty) input.dispatchEvent(new Event('change', { bubbles: true }))
    dirty = false
    begin = beginGesture(o.before)
  }
  function commit(value: number) {
    begin = beginGesture(o.before)
    write(value)
    finish()
  }
  function reset() {
    if (input.disabled) return
    tap?.cancel()
    if (o.onReset) o.onReset()
    else commit(o.defaultValue)
  }

  // Don't produce an interim edit, undo entry or brush action on double tap.
  function preview(x: number, value: number) {
    const apply = () => {
      cancel()
      if (root.isConnected) commit(value)
    }
    const outside = (e: PointerEvent) => { if (!root.contains(e.target as Node)) apply() }
    const timer = window.setTimeout(apply, 300)
    function cancel() {
      window.clearTimeout(timer)
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', apply, true)
      window.removeEventListener('pagehide', apply, true)
      tap = undefined
      paint(o.value)
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', apply, true)
    window.addEventListener('pagehide', apply, true)
    tap = { x, value, cancel }
    paint(value)
  }

  const outsideEditor = (e: PointerEvent) => { if (e.target !== editor) close(true) }
  function close(save: boolean, focus = false) {
    if (!editor) return
    const field = editor
    const value = parseSliderValue(field.value, suffix.textContent ?? '', o.entry)
    if (save && value === undefined && focus) {
      field.setAttribute('aria-invalid', 'true')
      field.setAttribute('aria-description', 'Enter a number or press Escape to cancel.')
      field.select()
      return
    }
    editor = undefined
    window.removeEventListener('pointerdown', outsideEditor, true)
    field.remove()
    suffix.remove()
    output.hidden = input.hidden = false
    if (focus) input.focus({ preventScroll: true })
    if (save && root.isConnected && value !== undefined) commit(value)
  }
  function typeValue() {
    if (editor || input.disabled) return
    tap?.cancel()
    const field = document.createElement('input')
    editor = field
    input.hidden = output.hidden = true
    suffix.textContent = typeof o.unit === 'function' ? o.unit(o.value) : o.unit ?? ''
    field.type = 'text'
    field.inputMode = o.min < 0 ? 'text' : 'decimal'
    field.setAttribute('aria-label', o.label)
    if (suffix.textContent) field.setAttribute('aria-description', suffix.textContent)
    field.oninput = () => {
      field.removeAttribute('aria-invalid')
      field.setAttribute('aria-description', suffix.textContent ?? '')
    }
    field.value = String(Number((o.entry?.show(o.value) ?? o.value).toFixed(8)))
    field.onblur = () => close(true)
    field.onkeydown = e => {
      e.stopPropagation()
      if (e.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return
      e.preventDefault()
      close(e.key === 'Enter', true)
    }
    root.append(field, suffix)
    field.focus()
    field.select()
    window.addEventListener('pointerdown', outsideEditor, true)
  }

  input.oninput = e => {
    if (!key && !dragging) begin = beginGesture(o.before)
    changed()
  }
  input.onkeydown = e => {
    if (e.key === 'Enter' || e.key === 'F2' || e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) {
        if (e.key === 'Enter' || e.key === 'F2') typeValue()
        else reset()
      }
    } else if (e.key.startsWith('Arrow') || ['Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      if (key !== e.key) begin = beginGesture(o.before)
      key = e.key
      e.stopPropagation()
    }
  }
  input.onkeyup = e => { if (e.key === key) key = '' }
  input.onblur = () => { key = '' }
  root.addEventListener('contextmenu', e => {
    if (editor || input.disabled) return
    if ((pointerType !== 'mouse' && dragging) || ('pointerType' in e && e.pointerType === 'touch')) {
      interrupted = true
      tap?.cancel()
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (o.customContext) return
    e.preventDefault()
    e.stopPropagation()
    interrupted = true
    reset()
  }, { signal: listeners.signal })
  root.addEventListener('pointerdown', down => {
    // Secondary touches are welcome. A finger may hold a note or another slider.
    if (editor || input.disabled || dragging || down.button !== 0 ||
        (down.ctrlKey && down.pointerType === 'mouse')) return
    down.preventDefault()
    pointerType = down.pointerType
    interrupted = false
    const touch = pointerType !== 'mouse'
    const onNumber = down.clientX >= output.getBoundingClientRect().left - 4
    // The second press may still become a drag. Reset only if it lifts in place.
    const again = !onNumber && !!tap && Math.abs(tap.x - down.clientX) <= (touch ? 16 : 8)
    tap?.cancel()
    const bounds = root.getBoundingClientRect()
    dragging = true
    dirty = false
    begin = beginGesture(o.before)
    // A plain drag follows the pointer. Starting with Shift adjusts from the
    // current value instead of jumping to the pointer first.
    const fine = !touch && down.shiftKey
    const origin = fine ? position(o.value, o.min, o.max, o.curve) : (down.clientX - bounds.left) / bounds.width
    const travel = fineTravel(down.clientX, fine, -origin * bounds.width, (1 - origin) * bounds.width)
    let axis: 'x' | 'y' | undefined
    function scrub(dx: number, dy: number, event: PointerEvent) {
      if (interrupted || input.disabled || !root.isConnected) return
      const moved = travel(event.clientX, !touch && event.shiftKey)
      const decided = axis
      axis ??= touch ? touchAxis(dx, dy) : Math.abs(dx) > 2 ? 'x' : undefined
      if (axis === 'y' || (!axis && event.type !== 'pointerup')) return
      // A scroll never gets here, so it can't leave a slider focused.
      if (!decided) input.focus({ preventScroll: true })
      const raw = sliderValue(o, parameter(origin + moved / bounds.width, o.min, o.max, o.curve))
      const value = o.snap?.(raw) ?? raw
      if (axis) write(value)
      // A slow double-click on the number must never apply an accidental
      // maximum gain or brush size. A drag starting there still adjusts.
      else if (onNumber) typeValue()
      else if (again) reset()
      else preview(event.clientX, value)
    }
    dragPointer(root, down, scrub, event => {
      if (event.type === 'pointerup') scrub(event.clientX - down.clientX, event.clientY - down.clientY, event)
      dragging = false
      finish()
    })
  }, { signal: listeners.signal })
  update(options)
  return {
    root, input, output, update, refresh,
    destroy() {
      interrupted = true
      listeners.abort()
      tap?.cancel()
      close(false)
      caption.remove()
      input.remove()
      output.remove()
    },
  }
}
