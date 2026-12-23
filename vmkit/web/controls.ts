export type Curve = 'linear' | 'log' | 'cubic'
const unit = (x: number) => Math.max(0, Math.min(1, x))

// Use finite ordered bounds. Logarithmic controls require a positive minimum.
export function position(value: number, min: number, max: number, curve: Curve = 'linear') {
  if (curve === 'log') return unit(Math.log(value / min) / Math.log(max / min))
  const t = unit((value - min) / (max - min))
  return curve === 'cubic' ? Math.cbrt(t) : t
}

export function parameter(fraction: number, min: number, max: number, curve: Curve = 'linear') {
  const t = unit(fraction)
  if (t === 0 || t === 1) return t ? max : min
  if (curve === 'log') return min * (max / min) ** t
  return min + (max - min) * (curve === 'cubic' ? t ** 3 : t)
}

// Call once per pointer until an axis wins. Give ties to the scroll view.
export function touchAxis(dx: number, dy: number, threshold = 8) {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < threshold) return
  return Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
}

// Call the result immediately before each real mutation, never on pointerdown.
export function beginGesture(checkpoint?: () => void) {
  let pending = checkpoint
  return () => {
    const mark = pending
    pending = undefined
    mark?.()
  }
}

export function trackpadForce(raw: number, click = 1, deep = 2) {
  if (!Number.isFinite(raw) || !Number.isFinite(click) || !Number.isFinite(deep) || deep <= click) return
  return unit((raw - click) / (deep - click))
}

// Track only the captured pointer. Tear down even when the window loses focus
// or a component is replaced before pointerup.
export function dragPointer(
  target: Element, down: PointerEvent,
  move: (dx: number, dy: number, event: PointerEvent) => void,
  end?: (event: PointerEvent) => void,
) {
  const { pointerId, clientX, clientY } = down
  target.setPointerCapture(pointerId)
  const controller = new AbortController()
  const options = { signal: controller.signal }
  function finish(event: PointerEvent) {
    if (event.pointerId !== pointerId) return
    controller.abort()
    if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
    end?.(event)
  }
  window.addEventListener('pointermove', event => {
    if (event.pointerId === pointerId) move(event.clientX - clientX, event.clientY - clientY, event)
  }, options)
  window.addEventListener('pointerup', finish, options)
  window.addEventListener('pointercancel', finish, options)
  window.addEventListener('lostpointercapture', finish, options)
  window.addEventListener('blur', () => finish(new PointerEvent('pointercancel', { pointerId })), options)
}
