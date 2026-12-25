import { useLayoutEffect, useRef } from 'preact/hooks'
import type { JSX } from 'preact'
import { cpuZoom } from './cpuZoom.ts'
import { pansCanvas, transformView, type View } from './viewport.ts'
import { BrushPressure, listenForForce, pressureStart, strokeTool, tabletSample, type FingerRange, type PressureSettings } from './pressure.ts'
import { contactWidth } from './footprint.ts'
import { bladeAngle } from './impasto.ts'
import { Smoother } from './brush.ts'
import { clamp } from './materials.ts'
import type { Brush, Tool, Point, Vec } from './materials.ts'
import type { Studio } from './studio.ts'

export type PressureSource = BrushPressure['source'] | 'Pen'

// The pointer and the touch Size preview should both predict the contact
// area at the current zoom. For scattered tips this outlines the whole group.
export function sizeCursor(el: HTMLElement, brush: Brush, tool: Tool, pressure: number, scale: number) {
  const { shape } = brush
  const oil = brush.medium === 'oil' && tool === 'paint'
  const blade = oil && shape === 'knife'
  const flat = oil && shape === 'flat'
  const scatter = oil && (shape === 'spray' || shape === 'stipple')
  const d = Math.max(5, contactWidth(brush, tool, pressure) * scale)
  el.style.width = d + 'px'
  el.style.height = (blade ? clamp(d / 16, 3, 6) : flat ? Math.max(4, d * 0.36) : d) + 'px'
  el.style.borderRadius = flat ? '14% / 36%' : ''
  el.classList.toggle('scatter', scatter)
}

export const fit = { x: 0, y: 0, zoom: 1 }
export type Reference = { src: string; overlay: boolean; opacity: number; grayscale: boolean }
type Props = {
  studio: Studio
  tool: Tool
  brush: Brush
  eraser: Brush
  view: View
  setView: (v: View) => void
  refImage?: Reference
  pick: (point: Point) => void
  change: (painted: boolean, pen?: boolean, source?: PressureSource) => void
  warn: (msg: string) => void
  setFitScale: (scale: number) => void
  pressure: PressureSettings
  fingerRange: FingerRange
  penOnly: boolean
  busy: boolean
  previewing: boolean
  drawing: { current: boolean }
}
type Pointer = JSX.TargetedPointerEvent<HTMLDivElement>
// Fixed when the pen lands. Its eraser end erases for just that stroke.
type Tip = { tool: Tool; brush: Brush }
type Drag = {
  kind: 'paint' | 'pan'
  tip: Tip
  start: Vec
  initial: View
  id: number
  smoother: Smoother
  pencil: boolean
  touch: boolean
  pressure?: BrushPressure
  control?: { id: number; y: number }
  trackpad?: boolean
  cursor?: Pointer
  squeeze?: number
  beginTouch?: () => void
}
type Pinch = { distance: number; origin: Vec; initial: View }

export function Surface({
  studio,
  tool,
  brush,
  eraser,
  view,
  setView,
  refImage,
  pick,
  change,
  warn,
  setFitScale,
  pressure: settings,
  fingerRange,
  penOnly,
  busy,
  previewing,
  drawing,
}: Props) {
  const frame = useRef<HTMLDivElement>(null),
    art = useRef<HTMLDivElement>(null)
  const resist = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { resist.current!.replaceChildren(studio.resist) }, [studio])
  const stack = useRef<HTMLDivElement>(null),
    cursor = useRef<HTMLDivElement>(null)
  const detail = useRef<HTMLCanvasElement>(null)
  const gauge = useRef<HTMLOutputElement>(null)
  const lastScroll = useRef(-Infinity)
  const currentView = useRef(view)
  const safariPinch = useRef<{ initial: View; origin: Vec }>()
  const touchPick = useRef<Point>()
  useLayoutEffect(() => { currentView.current = view }, [view])
  const guide = useRef({ x: 0, y: 0, angle: 0 })
  const scale = useRef(1),
    drag = useRef<Drag>(),
    fingers = useRef(new Map<number, Vec>()),
    pinch = useRef<Pinch>(),
    palms = useRef(new Set<number>())
  const { width, height } = studio.spec
  const bladeFill = brush.split
    ? `linear-gradient(to right, ${brush.color} ${100 - (brush.balance ?? 32)}%, ${brush.split} 0)`
    : brush.color
  function sizeArt(zoom: number) {
    art.current!.style.width = width * scale.current * zoom + 'px'
    art.current!.style.height = height * scale.current * zoom + 'px'
  }
  useLayoutEffect(() => {
    const container = frame.current!
    function resize() {
      const w = container.clientWidth, h = container.clientHeight
      if (!w || !h) return
      const before = scale.current
      scale.current = Math.min(w / width, h / height)
      setFitScale(scale.current)
      // Retain the centre of the drawing across a rotation or split view.
      const { zoom, x, y } = currentView.current
      const ratio = scale.current / before
      limit({ zoom, x: x * ratio, y: y * ratio })
      sizeArt(zoom)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(container)
    resize()
    return () => observer.disconnect()
  }, [studio, width, height, setFitScale, setView])
  useLayoutEffect(() => sizeArt(view.zoom), [view.zoom])
  useLayoutEffect(() => {
    const parent = stack.current!
    const children = [studio.base, ...studio.sheets.map((s) => studio.live?.display(s) ?? s.canvas)]
    const wetness = studio.wetnessSurface()
    if (wetness) children.push(wetness)
    if (parent.children.length !== children.length || children.some((c, i) => c !== parent.children[i]))
      parent.replaceChildren(...children)
    for (const sheet of studio.sheets) {
      const { visible, opacity } = sheet
      const canvas = studio.live?.display(sheet) ?? sheet.canvas
      canvas.style.opacity = String(opacity / 100)
      canvas.hidden = !visible
    }
    // Animation frames drain changed tiles, prioritizing the pen.
    if (!studio.log.length) studio.render()
  })
  const zoomed = view.zoom > 1 && !studio.wetMap && !busy && !previewing
  useLayoutEffect(() => {
    if (!zoomed) return
    const handle =
      studio.live?.zoom(art.current!, detail.current!) ?? cpuZoom(studio, art.current!, detail.current!)
    studio.requestDetail = handle.request
    return () => {
      handle.close()
      studio.requestDetail = undefined
    }
  }, [studio, studio.live, zoomed])
  // Unrelated UI changes (e.g. a palette opening) should leave an
  // already refined CPU view in place.
  useLayoutEffect(
    () => studio.requestDetail?.(),
    [
      studio,
      studio.live,
      zoomed,
      view,
      studio.paper,
      studio.light,
      studio.log.length,
      !!studio.activeStroke,
      studio.sheets.map((s) => [s.id, s.visible, s.opacity].join('/')).join(','),
    ],
  )

  function limit(v: View) {
    const w = Math.max(0, (frame.current!.clientWidth + width * scale.current * v.zoom) / 2 - 44)
    const h = Math.max(0, (frame.current!.clientHeight + height * scale.current * v.zoom) / 2 - 44)
    // A burst of scroll or magnification events can precede one render.
    const x = clamp(v.x, -w, w), y = clamp(v.y, -h, h)
    const current = currentView.current
    if (current.zoom === v.zoom && current.x === x && current.y === y) return
    currentView.current = { zoom: v.zoom, x, y }
    setView(currentView.current)
  }
  function relative(p: Vec) {
    const r = frame.current!.getBoundingClientRect()
    return { x: p.x - r.x - r.width / 2, y: p.y - r.y - r.height / 2 }
  }
  function zoomAt(initial: View, origin: Vec, to: Vec, factor: number) {
    if (!Number.isFinite(factor) || factor <= 0) return
    cursor.current!.hidden = true
    limit(transformView(initial, origin, to, factor))
  }
  function showPressure(value: number, x = guide.current.x, y = guide.current.y) {
    const el = gauge.current!
    el.hidden = false
    el.value = Math.round(value * 100) + '%'
    el.style.left = clamp(x + 16, 4, innerWidth - 64) + 'px'
    el.style.top = clamp(y - 48, 4, innerHeight - 34) + 'px'
  }

  // During a drag, the next pointer sample already includes the latest
  // force. Only add a stationary sample if the pressure is still pending
  // at the next frame. Leave the pulled string exactly where it was.
  function squeeze(d: Drag) {
    d.squeeze = undefined
    const last = d.smoother.last
    if (drag.current !== d || d.pencil || d.pressure?.source !== 'Force Touch' || !last) return
    const pressure = d.pressure.value
    if (Math.abs(last.pressure - pressure) < 0.005) return
    d.smoother.last = { ...last, pressure }
    studio.input.draw(d.smoother.last)
    if (d.cursor) moveCursor(d.cursor, true)
  }

  useLayoutEffect(() => {
    const el = frame.current!.parentElement!
    function magnify(e: Event) {
      if (busy || drag.current || fingers.current.size) return
      const { x, y, scale } = (e as CustomEvent<Vec & { scale: number }>).detail
      if (!el.contains(document.elementFromPoint(x, y))) return
      const pos = relative({ x, y })
      zoomAt(currentView.current, pos, pos, scale)
    }
    function gesture(e: Event) {
      // Safari on Mac reports cumulative scale, while direct iPad touches
      // already supply both positions. Never apply the same pinch twice.
      e.preventDefault()
      if (e.type === 'gestureend' || busy || drag.current || fingers.current.size) {
        safariPinch.current = undefined
        return
      }
      const g = e as MouseEvent & { scale: number }
      if (e.type === 'gesturestart') {
        const origin = relative({ x: g.clientX ?? guide.current.x, y: g.clientY ?? guide.current.y })
        safariPinch.current = { initial: currentView.current, origin }
      } else if (safariPinch.current) {
        const { initial, origin } = safariPinch.current
        zoomAt(initial, origin, origin, g.scale)
      }
    }
    function wheel(e: WheelEvent) {
      e.preventDefault()
      if (busy || pinch.current || safariPinch.current) return
      const d = drag.current
      const now = performance.now()
      if (d?.pressure && !d.pencil) {
        // A browser may expose a trackpad gesture only as scroll deltas.
        // Native contacts take priority to avoid counting motion twice.
        lastScroll.current = now
        if (settings.manual && !d.control && !d.trackpad && !e.ctrlKey) {
          const unit = e.deltaMode === 1 ? 14 : e.deltaMode === 2 ? 160 : 1
          d.pressure.beginAdjustment()
          showPressure(d.pressure.adjust((-e.deltaY * unit) / 440), e.clientX, e.clientY)
        }
        return
      }
      if (d) return
      // Don't move the canvas with the tail of a pressure gesture.
      if (now - lastScroll.current < 140) {
        lastScroll.current = now
        return
      }
      const from = currentView.current
      if (pansCanvas(e, window.dripPreciseScroll)) {
        limit({ ...from, x: from.x - e.deltaX, y: from.y - e.deltaY })
      } else {
        const pos = relative({ x: e.clientX, y: e.clientY })
        const unit = e.deltaMode === 1 ? 14 : e.deltaMode === 2 ? 160 : 1
        zoomAt(from, pos, pos, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.013 : 0.002)))
      }
    }
    function trackpad(e: Event) {
      const d = drag.current
      if (!settings.manual || !d?.pressure || d.pencil || d.touch || d.control) return
      const offset = (e as CustomEvent<number | null>).detail
      if (offset === null) {
        d.trackpad = false
        gauge.current!.hidden = true
        lastScroll.current = performance.now()
        return
      }
      if (!d.trackpad) d.pressure.beginAdjustment()
      d.trackpad = true
      showPressure(d.pressure.adjust(offset * 2.25))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    const gestures = ['gesturestart', 'gesturechange', 'gestureend']
    for (const name of gestures) el.addEventListener(name, gesture, { passive: false })
    window.addEventListener('drip-magnify', magnify)
    window.addEventListener('drip-trackpad', trackpad)
    const stop = settings.mode === 'auto' && listenForForce(el, (value, time) => {
      const d = drag.current
      if (!d?.pressure || d.pencil || d.touch) return
      if (d.pressure.press(value, time) !== undefined)
        d.squeeze ??= requestAnimationFrame(() => squeeze(d))
    })
    return () => {
      if (stop) stop()
      el.removeEventListener('wheel', wheel)
      for (const name of gestures) el.removeEventListener(name, gesture)
      window.removeEventListener('drip-magnify', magnify)
      window.removeEventListener('drip-trackpad', trackpad)
    }
  }, [studio, setView, settings, busy, brush, tool])

  function point(e: PointerEvent, rect: DOMRect, tip: Tip, d?: Drag, event = e): Point {
    const tablet = e.pointerType === 'mouse' ? tabletSample() : undefined
    const knife = tip.brush.medium === 'oil' && tip.brush.shape === 'knife' && tip.tool === 'paint'
    const force = e.pointerType === 'pen' ? e.pressure : (tablet?.[0] ?? 0)
    const hardware = e.pointerType === 'pen' || force > 0
    if (hardware && d) d.pencil = true
    const pressure = hardware
      ? clamp(Math.sqrt(force), 0.05)
      : d?.pencil
        ? (d.smoother.last?.pressure ?? 1)
        : (d?.pressure?.sample(e, event) ?? settings.firmness / 100)
    return {
      x: ((e.clientX - rect.left) * width) / rect.width,
      y: ((e.clientY - rect.top) * height) / rect.height,
      pressure,
      tiltX: knife ? e.tiltX || tablet?.[2] : undefined,
      tiltY: knife ? e.tiltY || tablet?.[3] : undefined,
    }
  }
  function pair() {
    const [a, b] = fingers.current.values()
    const origin = relative({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
    return { origin, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) }
  }
  // A pen that lands beside a resting palm takes over. The palm's mark is
  // withdrawn the way a pinch withdraws it, keeping Redo, and its contacts
  // are ignored until they lift.
  function yieldToPen() {
    const d = drag.current
    for (const id of fingers.current.keys()) palms.current.add(id)
    fingers.current.clear()
    pinch.current = undefined
    touchPick.current = undefined
    drag.current = undefined
    gauge.current!.hidden = true
    if (d?.kind === 'paint') {
      if (!d.beginTouch) studio.input.cancelTouch()
      d.beginTouch = undefined
      drawing.current = false
      change(false)
    }
  }
  function start(e: Pointer) {
    if (busy || e.button === 2) return
    const initialForce = pressureStart(e, settings.mode)
    safariPinch.current = undefined
    const pos = { x: e.clientX, y: e.clientY }
    if (e.pointerType === 'pen' && fingers.current.size && (!drag.current || drag.current.touch))
      yieldToPen()
    if (e.pointerType === 'touch') {
      palms.current.delete(e.pointerId)
      if (drag.current?.pencil) return
      if (drag.current && !drag.current.touch && !settings.manual) return
      fingers.current.set(e.pointerId, pos)
      e.currentTarget.setPointerCapture(e.pointerId)
      const d = drag.current
      if (d?.control) return
      const established = d?.pressure && (!d.touch || d.pressure.established(e.timeStamp))
      if (settings.manual && established && d?.pressure) {
        d.beginTouch?.()
        d.control = { id: e.pointerId, y: pos.y }
        d.pressure.beginAdjustment()
        showPressure(d.pressure.adjust(0), pos.x, pos.y)
        return
      }
      if (fingers.current.size === 2) {
        touchPick.current = undefined
        if (d?.kind === 'paint' && !d.beginTouch) {
          // Keep the mark if the artist switches to navigation mid-stroke.
          // Two contacts landing together must still leave no dot.
          interruptTouch(d)
        }
        gauge.current!.hidden = true
        drawing.current = false
        drag.current = undefined
        pinch.current = { ...pair(), initial: currentView.current }
        return
      }
      if (fingers.current.size > 2) return
    }
    if (drag.current || pinch.current) return
    const held = strokeTool(tool, e)
    const tip: Tip = { tool: held, brush: held === tool ? brush : eraser }
    startWith(e, tip, pos, initialForce)
  }
  function startWith(e: Pointer, tip: Tip, pos: Vec, initialForce: number | null | undefined) {
    const { tool, brush } = tip
    const p = point(e, art.current!.getBoundingClientRect(), tip)
    const inside = p.x >= 0 && p.y >= 0 && p.x < width && p.y < height
    // Leave room for a short lead-in, even with a fine nib. Fingers
    // and the hand tool can still pan from anywhere in this margin.
    const edge = clamp(brush.size * 0.5, 28, 72)
    const pencil = e.pointerType === 'pen' || (e.pointerType === 'mouse' && !!tabletSample()?.[0])
    const grazing =
      pencil &&
      tool !== 'sample' &&
      !e.altKey &&
      Math.hypot(p.x - clamp(p.x, 0, width), p.y - clamp(p.y, 0, height)) < edge
    const pan =
      tool === 'pan' || e.button === 1 || (!inside && !grazing) || (penOnly && e.pointerType === 'touch')
    if (!pan && (tool === 'sample' || e.altKey)) {
      if (e.pointerType === 'touch') touchPick.current = p
      else pick(p)
      return
    }
    if (!pan && (!studio.current.visible || !studio.current.opacity)) {
      warn(studio.current.visible ? 'Raise Opacity in Layers to paint' : 'Show the active layer to paint')
      return
    }
    if (!pan && studio.current.layer.masked) {
      if (tool === 'paint' && brush.medium === 'oil') {
        warn('Peel the mask or switch layers before working in oil')
        return
      }
      if (tool === 'smudge' && ((brush.medium === 'oil' && brush.scrape) ||
          brush.target === 'oil' || (brush.target !== 'wash' && [...studio.current.layer.tiles.values()].some(t => t.oil)))) {
        warn('Choose Wash to smudge over masking fluid, or peel the mask to move oil')
        return
      }
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    const smoother = new Smoother()
    const pressure = !pan && !pencil ? new BrushPressure(e, settings, fingerRange, initialForce) : undefined
    if (pressure) p.pressure = pressure.value
    const d: Drag = {
      kind: pan ? 'pan' : 'paint',
      tip,
      initial: currentView.current,
      start: pos,
      id: e.pointerId,
      smoother,
      pencil,
      touch: e.pointerType === 'touch',
      pressure,
    }
    drag.current = d
    if (!pan && tool !== 'sample') {
      drawing.current = true
      const begin = () => {
        d.beginTouch = undefined
        studio.input.act({
          kind: 'stroke',
          tool,
          brush: { ...brush },
          seed: Math.floor(Math.random() * 2147483647),
        }, d.touch)
        studio.input.draw(smoother.pull(p, brush.smooth))
      }
      if (d.touch) {
        // Avoid even a transient dot (and a GPU undo snapshot) while a
        // second finger lands. Movement or a quick tap flushes immediately.
        d.beginTouch = begin
        setTimeout(() => {
          if (drag.current === d && frame.current) d.beginTouch?.()
        }, 72)
      } else begin()
    }
    moveCursor(e, inside || grazing)
  }
  function moveCursor(e: Pointer, show: boolean) {
    const c = cursor.current!
    const { tool: active, brush: tip } = drag.current?.tip ?? { tool, brush }
    if (drag.current) drag.current.cursor = show ? e : undefined
    if (
      !show ||
      e.pointerType === 'touch' ||
      active === 'pan' ||
      active === 'sample' ||
      drag.current?.kind === 'pan'
    ) {
      c.hidden = true
      return
    }
    const oil = tip.medium === 'oil' && active === 'paint'
    const blade = oil && tip.shape === 'knife'
    const flat = oil && tip.shape === 'flat'
    c.style.background = blade ? bladeFill : ''
    const path = guide.current
    const dx = e.clientX - path.x,
      dy = e.clientY - path.y
    if (c.hidden || Math.hypot(dx, dy) >= 2) {
      path.angle = c.hidden ? 0 : Math.atan2(dy, dx)
      path.x = e.clientX
      path.y = e.clientY
    }
    c.hidden = false
    const tablet = e.pointerType === 'mouse' ? tabletSample() : undefined
    const force = e.pointerType === 'pen' ? e.pressure : tablet?.[0]
    const manual = drag.current?.pressure?.value ?? settings.firmness / 100
    const value = force ? Math.sqrt(force) : e.pointerType === 'pen' ? 1 : manual
    sizeCursor(c, tip, active, value, scale.current * currentView.current.zoom)
    let angle = flat ? path.angle + Math.PI / 2 : 0
    if (blade) {
      const cut = bladeAngle(
        tip.angle ?? 0,
        Math.cos(path.angle),
        Math.sin(path.angle),
        e.tiltX || tablet?.[2],
        e.tiltY || tablet?.[3],
      )
      angle = path.angle + cut + Math.PI / 2
    }
    c.style.transform =
      'translate3d(' + e.clientX + 'px,' + e.clientY + 'px,0) translate(-50%, -50%) rotate(' + angle + 'rad)'
  }
  function move(e: Pointer) {
    if (palms.current.has(e.pointerId)) return
    if (e.pointerType === 'touch' && fingers.current.has(e.pointerId)) {
      fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const d = drag.current
      if (d?.control?.id === e.pointerId && d.pressure) {
        const delta = (d.control.y - e.clientY) / Math.min(210, innerHeight * 0.38)
        showPressure(d.pressure.adjust(delta), e.clientX, e.clientY)
        return
      }
      if (pinch.current && fingers.current.size >= 2) {
        const a = pinch.current,
          b = pair()
        zoomAt(a.initial, a.origin, b.origin, b.distance / a.distance)
        return
      }
    }
    const d = drag.current
    const rect = art.current!.getBoundingClientRect()
    const inside =
      e.clientX >= rect.x && e.clientX < rect.right && e.clientY >= rect.y && e.clientY < rect.bottom
    if (!d) return moveCursor(e, inside)
    if (e.pointerId !== d.id) return
    if (d.kind === 'pan') {
      limit({ ...d.initial, x: d.initial.x + e.clientX - d.start.x, y: d.initial.y + e.clientY - d.start.y })
      return
    }
    if (d.beginTouch) {
      if (Math.hypot(e.clientX - d.start.x, e.clientY - d.start.y) < 2) return
      d.beginTouch()
    }
    const events = e.getCoalescedEvents?.()
    for (const m of events?.length ? events : [e])
      studio.input.draw(d.smoother.pull(point(m, rect, d.tip, d, e), d.tip.brush.smooth))
    moveCursor(e, inside)
    if (d.pressure && !d.control && !gauge.current!.hidden)
      showPressure(d.pressure.value, e.clientX, e.clientY)
  }
  // A system gesture can take capture mid-line. Keep the line, but
  // withdraw a stationary touch that was probably the start of a pinch.
  function interruptTouch(d: Drag) {
    const keep = !!d.pressure?.hasPath
    if (keep) studio.input.finish()
    else studio.input.cancelTouch()
    change(keep)
  }
  function end(e: Pointer) {
    if (palms.current.delete(e.pointerId)) return
    if (fingers.current.delete(e.pointerId)) {
      if (touchPick.current && e.type === 'pointerup') pick(touchPick.current)
      touchPick.current = undefined
      if (fingers.current.size < 2) pinch.current = undefined
      else if (pinch.current) pinch.current = { ...pair(), initial: currentView.current }
    }
    const d = drag.current
    if (d?.control?.id === e.pointerId) {
      d.control = undefined
      gauge.current!.hidden = true
      return
    }
    if (!d || e.pointerId !== d.id) return
    if (d.squeeze !== undefined) {
      cancelAnimationFrame(d.squeeze)
      if (e.type === 'pointerup') squeeze(d)
    }
    gauge.current!.hidden = true
    drag.current = undefined
    if (d.kind === 'paint') {
      if (d.touch && e.type !== 'pointerup') {
        drawing.current = false
        if (!d.beginTouch) interruptTouch(d)
        return
      }
      d.beginTouch?.()
      // Settle the pulled string at the release position, preserving pressure.
      if (e.type === 'pointerup' && d.smoother.last) {
        const p = point(e, art.current!.getBoundingClientRect(), d.tip)
        p.pressure = d.smoother.last.pressure
        p.tiltX = d.smoother.last.tiltX
        p.tiltY = d.smoother.last.tiltY
        studio.input.draw(p)
      }
      studio.input.finish()
      drawing.current = false
      change(true, d.pencil && e.type === 'pointerup', d.pencil ? 'Pen' : d.pressure?.source)
    }
    if (e.pointerType !== 'mouse') cursor.current!.hidden = true
  }
  return (
    <div
      class={'surface ' + (tool === 'pan' ? 'pan' : tool === 'sample' ? 'sample' : '')}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onPointerLeave={() => {
        cursor.current!.hidden = true
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div class="frame" ref={frame}>
        <div
          class="art"
          role="img"
          aria-label="Painting canvas"
          ref={art}
          style={{ left: 'calc(50% + ' + view.x + 'px)', top: 'calc(50% + ' + view.y + 'px)' }}
        >
          <div class="stack" ref={stack} />
          <canvas key={studio.live ? 'gpu' : 'cpu'} class="detail" hidden aria-hidden="true" ref={detail} />
          <div class="resist" ref={resist} hidden={!studio.current.visible || !studio.current.opacity} aria-hidden="true" />
          {refImage?.overlay && (
            <img
              class="trace"
              alt="Tracing reference"
              src={refImage.src}
              style={{ opacity: refImage.opacity / 100, filter: refImage.grayscale ? 'grayscale(1)' : undefined }}
            />
          )}
        </div>
      </div>
      <output class="pressure-gauge" hidden ref={gauge} aria-label="Current brush pressure" aria-live="off" />
      <div
        hidden
        class="cursor"
        ref={cursor}
        style={
          brush.medium === 'oil' && brush.shape === 'knife' && tool === 'paint'
            ? {
                borderRadius: '2px',
                background: bladeFill,
              }
            : undefined
        }
      />
    </div>
  )
}
