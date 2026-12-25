import assert from 'node:assert/strict'
import test from 'node:test'
import { listenForForce, pressureStart, type PressureMode } from '../src/pressure.ts'

// WebKit exposes pressure on MouseEvent separately from the pointer stream.
class MacMouse extends Event {
  static WEBKIT_FORCE_AT_MOUSE_DOWN = 1
  static WEBKIT_FORCE_AT_FORCE_MOUSE_DOWN = 2
  get webkitForce() { return 0 }
}

function browser(run: (surface: HTMLElement) => void) {
  const surface = new EventTarget() as HTMLElement
  const keys = ['window', 'MouseEvent'] as const
  const originals = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key))
  try {
    Object.assign(globalThis, { window: new EventTarget(), MouseEvent: MacMouse })
    run(surface)
  } finally {
    keys.forEach((key, i) => {
      if (originals[i]) Object.defineProperty(globalThis, key, originals[i]!)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
}

function down(surface: HTMLElement, mode: PressureMode = 'auto', pointerType = 'mouse') {
  let force: number | null | undefined
  surface.addEventListener('pointerdown', e => { force = pressureStart(e, mode) }, { once: true })
  const e = Object.assign(new Event('pointerdown', { cancelable: true }), { pointerType, button: 0 })
  surface.dispatchEvent(e)
  return [force, e.defaultPrevented]
}

function send(target: EventTarget, type: string, webkitForce: number, buttons = 1, time?: number) {
  const e = Object.assign(new Event(type, { cancelable: true }), { webkitForce, buttons, button: 0 })
  if (time !== undefined) Object.defineProperty(e, 'timeStamp', { value: time })
  return target.dispatchEvent(e)
}

test('Safari starts light, receives force clicks and drag pressure, then returns to an ordinary mouse', () =>
  browser(surface => {
    const samples: number[] = []
    const stop = listenForForce(surface, value => samples.push(value))
    assert.equal(send(surface, 'webkitmouseforcewillbegin', 1), false)
    assert.deepEqual(down(surface), [null, false])
    assert.equal(send(surface, 'mousedown', 1.25), false)
    send(window, 'webkitmouseforcechanged', 1.5)
    send(window, 'webkitmouseforcedown', 2.2)
    send(window, 'webkitmouseforceup', 1.75)
    send(window, 'mousemove', 1.125)
    send(window, 'webkitmouseforcechanged', 1)
    send(window, 'webkitmouseforcechanged', 0)
    send(window, 'webkitmouseforcechanged', NaN)
    send(surface, 'pointerup', 0)
    assert.deepEqual(samples, [.25, .5, 1, .75, .125, 0])
    samples.length = 0
    assert.deepEqual(down(surface), [undefined, false])
    send(surface, 'mousedown', 1)
    send(window, 'mousemove', 1)
    send(window, 'mousemove', 1.8, 0)
    stop()
    send(window, 'webkitmouseforcechanged', 1.8)
    assert.deepEqual(samples, [])
  }))

test('WebKit reports paired events at a deep click and a transient zero on the way back', () =>
  browser(surface => {
    const samples: number[] = []
    const stop = listenForForce(surface, value => samples.push(value))
    down(surface)
    send(window, 'webkitmouseforcechanged', 1.25, 0, 10)
    send(window, 'webkitmouseforcechanged', 2, 0, 20)
    send(window, 'webkitmouseforcedown', 2, 0, 20)
    send(window, 'webkitmouseforcechanged', 0, 0, 30)
    send(window, 'webkitmouseforceup', 0, 0, 30)
    send(window, 'webkitmouseforcechanged', 1.75, 0, 40)
    stop()
    assert.deepEqual(samples, [.25, 1, .75])
  }))

test('Safari force hints are scoped to a single surface and never override other input modes', () =>
  browser(surface => {
    const stop = listenForForce(surface, () => {})
    send(surface, 'webkitmouseforcewillbegin', 1)
    assert.deepEqual(down(new EventTarget() as HTMLElement), [undefined, false])
    send(surface, 'pointercancel', 0)
    assert.deepEqual(down(surface), [undefined, false])
    assert.deepEqual(down(surface, 'speed'), [undefined, true])
    assert.deepEqual(down(surface, 'fixed'), [undefined, true])
    assert.deepEqual(down(surface, 'auto', 'pen'), [undefined, true])
    assert.deepEqual(down(surface, 'auto', 'touch'), [undefined, true])
    stop()
  }))

test('browsers without trackpad force keep normal mouse handling', () =>
  browser(surface => {
    Object.assign(globalThis, { MouseEvent: class extends Event {} })
    const samples: number[] = []
    const stop = listenForForce(surface, value => samples.push(value))
    assert.deepEqual(down(surface), [undefined, true])
    assert.equal(send(surface, 'mousedown', 1), true)
    send(window, 'mousemove', 1.8)
    stop()
    assert.deepEqual(samples, [])
  }))

test('the Mac app uses its own pressure bridge and ignores WebKit force samples', () =>
  browser(surface => {
    window.webkit = { messageHandlers: { save: { postMessage() {} } } }
    window.dripForce = .3
    const samples: number[] = []
    const stop = listenForForce(surface, value => samples.push(value))
    assert.deepEqual(down(surface), [.3, true])
    send(window, 'webkitmouseforcechanged', 1.9)
    window.dispatchEvent(new CustomEvent('drip-force', { detail: .4 }))
    stop()
    window.dispatchEvent(new CustomEvent('drip-force', { detail: .6 }))
    assert.deepEqual(samples, [.4])
  }))
