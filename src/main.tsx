import { Component, render } from 'preact'
import type { ComponentChildren } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import {
  ArrowDownToLine,
  ArrowLeftRight,
  Blend,
  BookOpen,
  ChevronRight,
  CircleHelp,
  CirclePause,
  Clapperboard,
  Droplet,
  DropletOff,
  Eraser,
  FileImage,
  FilePlus2,
  FolderOpen,
  Gauge,
  GlassWater,
  Hand,
  Image,
  Images,
  LampDesk,
  Layers3,
  Maximize,
  Minus,
  Paintbrush,
  Pencil,
  Pipette,
  Plus,
  Redo2,
  Save,
  Share,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Undo2,
  Wind,
  X,
} from 'lucide'
import type { IconNode } from 'lucide'
import './style.css'
import {
  brushes,
  clamp,
  defaultBrush,
  defaultLight,
  defaultWater,
  environments,
  hasBristles,
  paints,
  papers,
} from './materials.ts'
import type { Brush, Environment, Light, Medium, Paper, Point, Residue, Shape, Tool, Water } from './materials.ts'
import { exportImage, printScales, type Format } from './print.ts'
import { accelerate } from './gpu/replay.js'
import { attach, warm } from './gpu/index.js'
import { Studio, restore } from './studio.ts'
import { externalScriptError } from './recovery.ts'
import { useOfflineStatus } from './offline.ts'
import type { Command, Spec } from './studio.ts'
import { activate, checkResume, currentCard, download, flushing, halt, importedFrom, loadPainting, openLocal, saveLocal,
  shareImage, supportsSharing } from './files.ts'
import { saveCopy } from './projectCopy.tsx'
import { library, type Painting } from './library.ts'
import { Gallery } from './Gallery.tsx'
import {
  OilSettings,
  OilRack,
  OilHelp,
  oilHints,
  PickupStatus,
  SmudgeModes,
  bladeOrder,
  selectPreset,
  smearMode,
  smearOrder,
} from './OilSettings.tsx'
import { canSetOil } from './oil.ts'
import { hasVisibleFlakes, residueProfile } from './bristles.ts'
import { PigmentComparison, tipLabel } from './Pigment.tsx'
import { pickupOnly } from './pickup.ts'
import { dab, hasDab, paperIcon, preview } from './swatches.ts'
import { Deferred } from './deferred.ts'
import { projectAccept } from './filenames.ts'
import { Btn, Chevron, Choice, Dial, Icon, Item, Panel, Range, Switch, TextField } from './controls.tsx'
import type { Open, Popup, Show } from './controls.tsx'
import { blankPaper, ColorChooser, colorName, Layers, NewPainting } from './dialogs.tsx'
import { exampleFile, exampleFor, examples, type Example } from './examples.ts'
import { Timelapse } from './Timelapse.tsx'
import { fit, Surface, sizeCursor, type PressureSource } from './Surface.tsx'
import type { Reference } from './Surface.tsx'
import { FingerRange, offeredPenOnly, penOnlySetting, pressureSettings, rememberPenOffer, savePenOnly, savePressure } from './pressure.ts'
import { PressurePanel } from './PressurePanel.tsx'
import { footprintLabel } from './footprint.ts'
import { tiltDegrees, tiltHandle } from './tilt.ts'

type ToolButton = [Tool, string, IconNode, string]
const paintTools: ToolButton[] = [
  ['paint', 'Paint', Paintbrush, 'B'],
  ['wet', 'Wet', Droplet, 'W'],
  ['lift', 'Lift', DropletOff, 'L'],
  ['mask', 'Masking fluid', Shield, 'M'],
  ['dry', 'Dry', Sun, 'D'],
  ['blow', 'Blow', Wind, 'F'],
  ['smudge', 'Smudge', Blend, 'S'],
  ['erase', 'Erase', Eraser, 'E'],
]
const otherTools: ToolButton[] = [
  ['sample', 'Pick color', Pipette, 'I'],
  ['pan', 'Pan', Hand, 'H'],
]
const tools = [...paintTools, ...otherTools]
const toolHints: Record<Tool, string> = {
  paint: 'Lay down color',
  wet: 'Add water so colors spread',
  lift: 'Blot pigment from a wet wash',
  mask: 'Protect the paper under your next strokes',
  dry: 'Dry a wash to stop its flow',
  blow: 'Push wet color along your stroke',
  smudge: 'Pull and blend wet paint',
  erase: 'Remove paint from this layer',
  sample: 'Pick a color from the painting',
  pan: 'Drag to move the canvas',
}
function actionName(command: Command) {
  switch (command.kind) {
    case 'stroke':
      if (command.tool === 'paint') return command.brush.medium + ' stroke'
      if (command.tool === 'dry' && command.brush.medium === 'oil') return 'setting oil'
      return tools.find(([id]) => id === command.tool)![1].toLowerCase() + ' stroke'
    case 'change':
      return command.changes.visible !== undefined ? 'layer visibility' :
        command.changes.opacity !== undefined ? 'layer opacity' : 'layer rename'
    default:
      return ({
        setOil: 'setting oil', dry: 'drying', peel: 'peeling the mask', add: 'adding a layer',
        clear: 'clearing a layer', delete: 'deleting a layer', raise: 'layer order', lower: 'layer order',
        paper: 'surface change',
      })[command.kind]
  }
}
const toolSizes: Record<Tool, number> = {
  paint: defaultBrush.size, wet: 158, lift: 74, mask: 12, dry: 158, blow: 200,
  smudge: 86, erase: 92, sample: 64, pan: 64,
}
const toolStrength = (tool: Tool) => tool === 'lift' || tool === 'smudge' ? defaultBrush.strength! : 100

// A band is a sample at the centre of a bundle, in brush coordinates.
function acrossTip(stops: string[]) {
  if (stops.length === 1) return stops[0]
  return 'linear-gradient(to right,' +
    stops.map((s, i) => s + ' ' + (i + .5) * 100 / stops.length + '%').join(',') + ')'
}

function pigmentStrip(stain: Residue, shape: Shape) {
  const bands = residueProfile(stain, shape)
  const metallic = hasVisibleFlakes(bands)
  const style = {
    background: acrossTip(bands.map(b => b.color)),
    '--flakes': metallic ? acrossTip(bands.map(b => 'rgba(255,255,255,' + b.metal + ')')) : 'none',
  }
  const colors = bands.length === 1 ? colorName(bands[0].color) :
    [bands[0], bands[bands.length >> 1], bands.at(-1)!].map(b => colorName(b.color)).join(', ')
  const description = tipLabel(shape) + (metallic ? ', metallic pigment' : ', pigment') +
    (bands.length > 1 ? ' in bands, left to right' : '') + ', ' + colors
  const hairs = hasBristles(shape) || shape === 'wash' || shape === 'rigger'
  const strip = (
    <span class={'tip-strip' + (hairs ? ' hairs' : '')} role="img"
      aria-label={description}>
      <i style={style} />
      {metallic && <Icon i={Sparkles} size={13} />}
    </span>
  )
  return { strip, description }
}

const defaultReferenceOpacity = 40
const titles: Partial<Record<Popup, string>> = {
  new: 'New painting',
  replace: 'Open painting',
  gallery: 'My paintings',
  rename: 'Rename painting',
  brush: 'Brushes',
  tuning: 'Brush settings',
  pressure: 'Brush pressure',
  oilHelp: 'Oil paint tips',
  pigment: 'Next stroke',
  paper: 'Surface',
  time: 'Water & drying',
  tilt: 'Canvas tilt',
  light: 'Lighting',
  layers: 'Layers',
  color: 'Color',
  split: 'Split load',
  reference: 'Reference',
  replay: 'Timelapse',
  help: 'Studio guide',
  export: 'Export',
  share: 'Share painting',
  examples: 'Examples',
}
// Dialogs that cover the studio. Undo and Redo wait until they close.
const modals: Popup[] = ['new', 'replace', 'gallery', 'replay', 'help', 'rename', 'share']
const typing = (el: Element | null) => !!el?.matches('input:not([type=range]),select,textarea')
// Set once the first stroke in this browser lifts.
const paintedKey = 'drip.painted.v1'
function paintedBefore() {
  try {
    return localStorage.getItem(paintedKey) !== null
  } catch {
    return false
  }
}

// Why this page isn't autosaving, or '' while it is.
type Off = '' | 'storage' | 'fault'
type Destination = File | Spec | number
const offText: Partial<Record<Off, string>> = {
  storage: 'Can’t reach saved paintings. Save a project copy before closing Drip.',
  fault: 'Something went wrong, so autosave stopped with your last autosave intact. Save a copy, then reload.',
}
// After an error the studio didn't expect, the painting may be half
// changed, so it is never autosaved again in this session.
let faulted = false
let sync: (() => void) | undefined
function fault(error: unknown) {
  if (faulted || (error as Error | undefined)?.name === 'AbortError') return
  faulted = true
  halt()
  sync?.()
}
// The painting on screen, for the error fallback's project copy.
let shown: Studio | undefined

// A render error would otherwise leave a blank window.
class Boundary extends Component<{ children: ComponentChildren }, { failed?: boolean; copy?: string }> {
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    console.error(error)
    fault(error)
  }
  render() {
    if (!this.state.failed) return this.props.children
    const copy = async () => {
      try {
        await saveCopy(JSON.stringify(shown!.project), shown!.spec.name, importedFrom(shown!))
      } catch {
        this.setState({ copy: 'Couldn’t save a copy of this painting.' })
      }
    }
    return (
      <div class="loading">
        <section class="card recovery">
          <h2 role="alert">Something went wrong</h2>
          <p>Your last autosave is kept as it was. Save a project copy of what was on screen, then reload.</p>
          {this.state.copy && <p>{this.state.copy}</p>}
          <button class="secondary" onClick={copy}>
            Save a project copy
          </button>
          <button class="secondary" onClick={() => location.reload()}>
            Reload
          </button>
        </section>
      </div>
    )
  }
}

// Install each listener once. Its handler still sees the latest zoom,
// active tool and open dialog, including on the first event after a commit.
function useWindowEvent<E extends Event>(type: string, handler: (e: E) => void, capture = false) {
  const latest = useRef(handler)
  useLayoutEffect(() => { latest.current = handler })
  useLayoutEffect(() => {
    const dispatch = (e: Event) => latest.current(e as E)
    window.addEventListener(type, dispatch, capture)
    return () => window.removeEventListener(type, dispatch, capture)
  }, [type, capture])
}

// The tip preview simulates a stroke and encodes a PNG. Scrubbing a slider
// or a color changes the actual brush immediately, while its picture follows
// a few times a second. Skip it in a closed drawer and under a moving pen.
type PreviewProps = {
  draw: () => string
  drawing: { current: boolean }
  className?: string
  alt?: string
  delay?: number
  // The picture is already cached, so there is nothing to wait for.
  ready?: boolean
}
function BrushPreview({ draw, drawing, className, alt = '', delay = 140, ready }: PreviewProps) {
  const [src, setSrc] = useState<string>()
  const image = useRef<HTMLImageElement>(null)
  const latest = useRef(draw)
  const redraw = useRef<Deferred>()
  useLayoutEffect(() => {
    const el = image.current!
    const task = redraw.current = new Deferred(() => setSrc(latest.current()), () => drawing.current, delay)
    task.request()
    // Fill a visible preview before its first paint.
    task.show(el.getClientRects().length > 0)
    const observer = new IntersectionObserver(entries => task.show(entries.at(-1)!.isIntersecting))
    observer.observe(el)
    return () => {
      observer.disconnect()
      task.cancel()
    }
  }, [])
  useLayoutEffect(() => {
    if (draw === latest.current) return
    latest.current = draw
    if (ready) {
      redraw.current!.cancel()
      setSrc(draw())
    } else redraw.current!.request()
  }, [draw])
  return <img ref={image} src={src} class={className} alt={alt} />
}
// The selected color. Its delay differs from the brush preview's so that a
// drag doesn't draw both in the same frame.
function ColorDab({ color, drawing }: { color: string; drawing: { current: boolean } }) {
  const draw = useCallback(() => dab(color), [color])
  return <BrushPreview draw={draw} drawing={drawing} delay={90} ready={hasDab(color)} />
}

function App({ warning, autosave }: { warning: string; autosave: Off }) {
  const [studio, setStudio] = useState(() => shown!)
  const offline = useOfflineStatus()
  // Before anything else can throw.
  shown = studio
  const [brush, setBrush] = useState(defaultBrush)
  const [tool, select] = useState<Tool>('paint')
  const [space, setSpace] = useState(false)
  const [view, setView] = useState(fit),
    [scale, setScale] = useState(1)
  const speed = studio.speed
  const [open, panel] = useState<Open>()
  const comparing = open?.id === 'pigment'
  // A failure or a risk to saved work stays until dismissed or replaced.
  const [notice, setNotice] = useState<{ text: string; sticky: boolean; quick?: boolean }>({ text: warning, sticky: true })
  const message = (text: string, sticky = false) => setNotice({ text, sticky })
  const feedback = (text: string) => setNotice(old => old.text && old.sticky ? old :
    { text, sticky: false, quick: true })
  const [off, setOff] = useState(autosave)
  const [unsaved, setUnsaved] = useState(false)
  const [opening, setOpening] = useState<Destination>()
  const [imports, setImports] = useState<File[]>([])
  const opener = useRef<AbortController>()
  const [task, wait] = useState('')
  const [rebuilding, setRebuilding] = useState('')
  const recovery = studio.live?.recovering
  const busy = task || rebuilding || (recovery === undefined ? '' : 'Restoring paint · ' + recovery + '%')
  const [density, setDensity] = useState('1')
  const [format, setFormat] = useState<Format>('png')
  const [prepared, setPrepared] = useState<{ file: File; retry: boolean }>()
  // Set while Export explains a failed JPEG and offers a PNG instead.
  const [failedJPEG, setFailedJPEG] = useState<{ sharing: boolean; size: string }>()
  const [reference, setReference] = useState<Reference>()
  const [compact, setCompact] = useState(false)
  const [pickMode, setPickMode] = useState<'paint' | 'appearance'>('paint')
  const [penOnly, requirePen] = useState(penOnlySetting)
  const [offerPen, setOfferPen] = useState(false)
  const offered = useRef(false)
  const choosePen = (on: boolean) => {
    offered.current = true
    setOfferPen(false)
    requirePen(on)
    savePenOnly(on)
  }
  const [pressure, setPressure] = useState(pressureSettings)
  const [lastSource, setLastSource] = useState<PressureSource>()
  const [fingerRange] = useState(() => new FingerRange())
  useEffect(() => savePressure(pressure), [pressure])
  const [, bump] = useState(0)
  const [rate, setRate] = useState<number>()
  const [wet, isWet] = useState(studio.wet)
  const drawing = useRef(false),
    untouchedExample = useRef(false),
    changed = useRef(false),
    flowed = useRef(false)
  const imageInput = useRef<HTMLInputElement>(null),
    projectInput = useRef<HTMLInputElement>(null)
  const file = useRef<HTMLDivElement>(null)
  // Each medium keeps its tip and paint settings. Diameter and the primary color travel with you.
  const recipes = useRef<Record<Medium, Brush>>({
    watercolor: defaultBrush,
    oil: { ...defaultBrush, medium: 'oil', shape: 'knife' },
  })
  const diameters = useRef({ rigger: 7, regular: defaultBrush.size })
  const smudgeTips = useRef<Partial<Record<Medium, Shape>>>({})
  const secondary = useRef('#fff0bf')
  const sizes = useRef({ watercolor: { ...toolSizes }, oil: { ...toolSizes } })
  const forces = useRef<Partial<Record<Tool, number>>>({})
  const show: Show = (id) => async (e) => {
    if (open?.id === id && open.opener === e.currentTarget) return close()
    const anchor = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const opener = e.currentTarget as Element
    if (id === 'layers') {
      await studio.live?.ready()
      studio.render()
    }
    panel({id, anchor, opener})
  }
  const menu = (id: Popup) => panel({ id, anchor: file.current!.getBoundingClientRect() })
  const close = () => {
    panel(undefined)
    setPrepared(undefined)
    setFailedJPEG(undefined)
    setOpening(undefined)
  }
  const closeInspector = () => {
    if (comparing) close()
    setCompact(false)
  }
  const update = () => {
    untouchedExample.current = false
    bump((n) => n + 1)
    changed.current = true
  }
  // Trying the lamp, tilt and water settings is part of exploring a study.
  // Its first edit saves the chosen settings along with the marks.
  const adjustScene = () => {
    if (untouchedExample.current) bump(n => n + 1)
    else update()
  }
  // An unpainted sheet invites the first stroke, including the starter
  // landscape, which is imported paint with an empty log. Any touch on the
  // canvas puts the card away for the session.
  const welcome = useRef<HTMLDivElement>(null),
    greeted = useRef(false),
    askedToKeep = useRef(false),
    painted = useRef<boolean>()
  painted.current ??= paintedBefore()
  // An opened example says what to try until the canvas is touched or the
  // painting is edited.
  const [example, setExample] = useState<Example>()
  const tip = useRef<HTMLDivElement>(null),
    tried = useRef<Example>()
  const wakeCanvas = useRef<() => void>()
  const greet = (e: PointerEvent) => {
    if (!(e.target as Element).closest('.surface')) return
    if (offerPen && !notice.text) setOfferPen(false)
    // The first dab goes straight to the engine, without a UI render.
    wakeCanvas.current?.()
    greeted.current = true
    tried.current = example
    // A stroke may be starting, so hide the cards without a render.
    if (welcome.current) welcome.current.hidden = true
    if (tip.current) tip.current.hidden = true
  }
  const lifted = (committed: boolean, pen?: boolean, source?: PressureSource) => {
    if (!committed) {
      bump(n => n + 1)
      return
    }
    update()
    if (notice.quick) message('')
    if (source) setLastSource(source)
    if (pen && !penOnly && !offered.current) {
      offered.current = true
      if (!offeredPenOnly()) {
        rememberPenOffer()
        setOfferPen(true)
      }
    }
    // Ask from the first real gesture of each visit. A browser that refuses
    // a new site can agree once Drip is installed or used often. A refusal or
    // a private browser must not prevent drawing or ordinary IndexedDB saves.
    if (!askedToKeep.current) {
      askedToKeep.current = true
      if (!window.webkit?.messageHandlers?.save) {
        try { void navigator.storage?.persist?.().catch(() => {}) } catch {}
      }
    }
    if (painted.current) return
    painted.current = true
    try {
      localStorage.setItem(paintedKey, '1')
    } catch {}
  }
  const rinse = (notify = false) => {
    if (comparing) close()
    if (drawing.current) return
    // A pending GPU lift can still deliver pigment. Otherwise a clean
    // brush has nothing to save, especially on a new sheet or an example.
    if (!studio.residue && !studio.oilLoad && !studio.live?.blocked) {
      if (notify) feedback('Brush is already clean')
      return
    }
    studio.input.rinse()
    update()
    if (notify) feedback('Brush rinsed')
  }
  const change = (part: Partial<Brush>) => {
    // An empty oil brush uses a different comparison and has no palette.
    if (comparing && part.load === 0 && brush.medium === 'oil') close()
    if (pickupOnly(brush) && (part.load || (part.shape && !hasBristles(part.shape)))) {
      // Refill the tip as one action. Returning to zero starts empty.
      rinse()
    }
    setBrush((b) => {
      const next = { ...b, ...part }
      if (next.medium === 'oil' && !next.load && !hasBristles(next.shape)) next.load = defaultBrush.load
      return next
    })
  }
  const water = (part: Partial<Water>) => {
    studio.water = { ...studio.water, ...part }
    adjustScene()
  }
  const lighting = (part: Partial<Light>) => {
    studio.setLight({ ...studio.light, ...part })
    adjustScene()
  }
  const showWater = (visible: boolean) => {
    studio.input.showWater(visible)
    bump((n) => n + 1)
  }
  const hiddenGuide = studio.wetnessHidden
  const wetnessScope = hiddenGuide
    ? `Wetness · ${studio.current.name} (${hiddenGuide})`
    : `Wetness · ${studio.current.name} only`
  const wetnessHint = hiddenGuide
    ? studio.current.visible ? 'Raise opacity to see the guide.' : 'Show this layer to see the guide.'
    : 'Select a layer to check its wetness.'
  const wetnessControls = () => (
    <>
      <Switch label="Show wetness" value={!!studio.wetMap} set={showWater} />
      {studio.wetMap && (
        <div class="wetness-key">
          <div>Active layer · <bdi>{studio.current.name}</bdi></div>
          {hiddenGuide ? (
            <div>{wetnessHint}</div>
          ) : (
            <div class="water-key" role="group" aria-label="Wetness patterns">
              <span role="img" aria-label="Water, rising stripes">Water</span>
              <span role="img" aria-label="Damp paper, dots">Damp</span>
              <span role="img" aria-label="Set oil, falling stripes">Set oil</span>
            </div>
          )}
          {!hiddenGuide && <div>Fresh oil adds no pattern.</div>}
        </div>
      )}
    </>
  )
  // A second finger, a pen beside a finger or a shortcut can reach the
  // controls before the stroke lifts. Edits to the painting wait for it.
  const act = (cmd: Command) => {
    if (drawing.current) return false
    studio.input.act(cmd)
    update()
    return true
  }
  const done = (cmd: Command) => {
    if (act(cmd)) close()
  }
  const size = (n: number) => change({ size: Math.round(clamp(n, 1, 350)) })
  // Touch has no cursor ring. While Size moves, outline the tip briefly
  // at the centre of the canvas, at the current zoom.
  const ring = useRef<HTMLDivElement>(null),
    hideRing = useRef(0)
  const showSize = (n: number) => {
    size(n)
    const el = ring.current!,
      frame = document.querySelector('.frame')!.getBoundingClientRect()
    const tip = { ...activeBrush, size: Math.round(clamp(n, 1, 350)) }
    sizeCursor(el, tip, tool, pressure.firmness / 100, scale * view.zoom)
    el.dataset.caption = footprintLabel(tip, tool, pressure.firmness / 100, scale * view.zoom) +
      ' · ' + pressure.firmness + '% pressure'
    el.style.transform =
      'translate3d(' + (frame.x + frame.width / 2) + 'px,' + (frame.y + frame.height / 2) + 'px,0) translate(-50%, -50%)'
    el.hidden = false
    clearTimeout(hideRing.current)
    hideRing.current = window.setTimeout(() => {
      el.hidden = true
    }, 600)
  }
  const zoom = (by: number) => {
    const z = clamp(view.zoom * by, 0.25, 10)
    setView({ x: (view.x * z) / view.zoom, y: (view.y * z) / view.zoom, zoom: z })
  }
  const selected = (next: Tool, medium = brush.medium, overrides: Partial<Brush> = {}) => {
    if (next === 'mask') medium = 'watercolor'
    const from = brush.medium
    if (comparing && from !== medium) close()
    if (tool !== 'sample' && tool !== 'pan') {
      sizes.current[from][tool] = brush.size
      forces.current[tool] = brush.strength
    }
    recipes.current[from] = brush
    sizes.current[medium].paint = sizes.current[from].paint
    const recipe = recipes.current[medium]
    setBrush({
      ...recipe,
      color: brush.color,
      ...(overrides.color && pickupOnly(recipe) && { load: defaultBrush.load }),
      size: sizes.current[medium][next],
      strength: forces.current[next] ?? toolStrength(next),
      ...overrides,
    })
    select(next)
  }
  const explainedMix = useRef(false)
  const choose = (color: string, metal?: boolean) => {
    if (!comparing && !explainedMix.current && stain && color !== brush.color) {
      explainedMix.current = true
      feedback('Paint on the brush will mix in. Rinse to start fresh.')
    }
    if (tool !== 'paint') selected('paint')
    change({ color, metallic: metal ?? brush.metallic, ...(pickupOnly(brush) && { load: defaultBrush.load }) })
  }
  const pick = async (p: Point) => {
    await studio.live?.ready()
    const material = pickMode === 'paint' && (studio.live ? await studio.live.material(p) : studio.material(p))
    if (!material) {
      choose(studio.sample(p), false)
      change({ split: undefined })
      return
    }
    selected('paint', material.medium, { ...material, split: undefined })
  }
  const moveHistory = async (direction: 'undo' | 'redo') => {
    if (drawing.current || busy || opener.current) return
    const stack = direction === 'undo' ? studio.history : studio.future
    if (!stack.length && !studio.live?.blocked) return
    const replay = stack.at(-1)?.replay ? new AbortController() : undefined
    const title = direction === 'undo' ? 'Undoing edit' : 'Redoing edit'
    if (replay) {
      opener.current = replay
      advance.current = false
      setRebuilding(title + '…')
    }
    const options = replay && {
      signal: replay.signal,
      progress: (f: number) => setRebuilding(title + ' · ' + Math.min(99, Math.floor(f * 100)) + '%'),
    }
    try {
      if (studio.live) await studio.live[direction](options)
      else await studio[direction](undefined, options)
      if (!replay?.signal.aborted) {
        update()
        // A queued GPU stroke may have completed before the undo ran.
        const moved = (direction === 'undo' ? studio.future : studio.history).at(-1)
        if (moved) {
          const paused = studio.wet && studio.speed > 0 && studio.future.length > 0
          const text = (direction === 'undo' ? 'Undid ' : 'Redid ') + actionName(moved.entry.command)
          feedback(text + (paused ? ' · Water paused for Redo' : ''))
        }
      }
    } catch {
      if (!replay?.signal.aborted) message('Could not restore that edit. Your painting is unchanged.', true)
    } finally {
      if (replay) {
        if (opener.current === replay) opener.current = undefined
        setRebuilding('')
      }
    }
  }
  const undo = () => moveHistory('undo')
  const redo = () => moveHistory('redo')
  useEffect(() => attach(studio, () => bump(n => n+1)), [studio])
  const advance = useRef(true)
  advance.current = !busy && open?.id !== 'replay'
  useLayoutEffect(() => {
    let raf = 0,
      debt = 0,
      last = performance.now(),
      wasWet = studio.wet
    isWet(wasWet)
    setRate(undefined)
    let start = last, steps = 0, painted = last, pending = 0
    // Fast-forward can integrate several steps per display. A pen edit
    // always gets the next frame, even over a large moving wash.
    const batch = Math.min(4, speed)
    // Short tasks leave gaps for pointer events. A large wash can span
    // several display frames, while pen tiles are painted on the next one.
    const queue = new MessageChannel()
    let scheduled = false
    const running = () =>
      studio.wet && advance.current && speed > 0 && !studio.future.length && !document.hidden
    function schedule() {
      if (!scheduled && !studio.live?.blocked && running() && debt >= 1) {
        scheduled = true
        queue.port2.postMessage(0)
      }
    }
    queue.port1.onmessage = () => {
      scheduled = false
      if (!running() || debt < 1) return
      const deadline = performance.now() + (drawing.current ? 3 : 5)
      // Drain pen edits immediately. During a large wash the animation
      // frame owns shading so dirty tiles can coalesce across fluid steps.
      if (studio.dirty && drawing.current) studio.render(deadline)
      while (performance.now() < deadline && debt >= 1 && running()) {
        if (!studio.input.advance(deadline)) break
        debt--
        steps++
        pending++
        flowed.current = true
      }
      schedule()
    }
    const tick = (now: number) => {
      if (running()) {
        debt = Math.min(Math.max(2, speed), debt + clamp(now - last, 0, 75) * speed * 0.032)
        schedule()
        if (now - start >= 700) {
          const measured = (steps * 1000) / (32 * (now - start))
          setRate(measured < speed * 0.9 ? Math.max(0.1, Math.round(measured * 10) / 10) : undefined)
          start = now
          steps = 0
        }
      } else {
        debt = steps = 0
        start = now
      }
      if (studio.wet !== wasWet) {
        wasWet = studio.wet
        isWet(wasWet)
        if (!wasWet) setRate(undefined)
      }
      // If a whole step is already waiting, let it catch up before
      // shading the same tiles again. Never delay a live pen mark.
      const group = debt >= 1 ? Math.max(2, batch) : batch
      if (studio.dirty && (drawing.current || !running() || !pending || pending >= group || now - painted >= 64)) {
        studio.render(performance.now() + (drawing.current ? 4 : 7))
        painted = now
        pending = 0
      }
      last = now
      raf = drawing.current || studio.dirty || running() ? requestAnimationFrame(tick) : 0
    }
    function wake() {
      if (raf || document.hidden) return
      last = start = performance.now()
      steps = 0
      raf = requestAnimationFrame(tick)
    }
    wakeCanvas.current = wake
    document.addEventListener('visibilitychange', wake)
    return () => {
      wakeCanvas.current = undefined
      document.removeEventListener('visibilitychange', wake)
      cancelAnimationFrame(raf)
      queue.port1.close()
      queue.port2.close()
    }
  }, [studio, speed])
  // Commits include GPU completions, Undo, and changes to the clock.
  // A dry, unchanged painting needs no continuous display callbacks.
  useLayoutEffect(() => wakeCanvas.current?.())

  const pendingSave = useRef(0)
  const failedSave = useRef(false)
  const persist = async (tiles: boolean, leaving = false) => {
    if (untouchedExample.current) return true
    if (off || faulted) return false
    const before = currentCard(studio)
    pendingSave.current++
    const ok = await saveLocal(studio, tiles, leaving)
    if (shown !== studio) return ok
    pendingSave.current--
    failedSave.current = !ok
    setUnsaved(!ok)
    if (ok && before && before.id !== currentCard(studio)?.id)
      message('Another tab changed this painting. Your copy is in My paintings.', true)
    if (!ok) changed.current = true
    return ok
  }
  useLayoutEffect(() => {
    activate(studio)
    pendingSave.current = 0
    failedSave.current = false
    setUnsaved(false)
  }, [studio])
  // Install pagehide and the Mac quit hook in the same commit as the new
  // canvas. A quit immediately after a Finder import must save that copy.
  useLayoutEffect(() => {
    let lastSnapshot = performance.now(), lastSave = lastSnapshot, unsnapped = false, cancelled = false
    async function save(event?: Event) {
      if (off || faulted || shown !== studio || untouchedExample.current) return
      if (flowed.current && (event || performance.now() - lastSave >= 3800)) changed.current = true
      // Keep the portable log current throughout a wash. Reading pixels back
      // from a moving sheet can stall the next pen contact, so checkpoint it
      // less often. Still checkpoint on settling, pausing, hiding or quitting.
      const settled = !studio.wet || !!studio.future.length || !speed
      if (!changed.current && !(unsnapped && (event || settled)) && !(event && studio.live?.blocked)) return
      lastSave = performance.now()
      flowed.current = false
      const snapshot = !drawing.current && (Boolean(event) || settled || lastSave - lastSnapshot >= 60_000)
      if (snapshot) lastSnapshot = lastSave
      unsnapped = !snapshot
      changed.current = !!studio.live?.blocked && !snapshot
      const live = studio.live
      if (snapshot && live && (live.unsynced || live.blocked)) {
        // Commit the log first. A readback can take long enough for the
        // user to switch paintings, close the tab or start another stroke.
        if (!await persist(false) || cancelled || shown !== studio || drawing.current) return
        await live.sync()
        if (!cancelled && !drawing.current && shown === studio) await persist(true)
      } else await persist(snapshot)
    }
    const id = window.setInterval(() => {
      if (!drawing.current && !pendingSave.current) save()
    }, 1300)
    window.dripFlush = async () => {
      if (untouchedExample.current) return true
      await studio.live?.ready()
      if (!studio.log.length && !currentCard(studio) && !changed.current) return true
      if (!await persist(false, true)) return false
      await studio.live?.sync()
      if (!await persist(true)) return false
      await flushing()
      return true
    }
    const warn = (e: BeforeUnloadEvent) => {
      if (untouchedExample.current) return
      if ((off && studio.log.length) || failedSave.current || pendingSave.current || changed.current) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    window.addEventListener('beforeunload', warn)
    window.addEventListener('pagehide', save)
    window.addEventListener('drip-flush', save)
    document.addEventListener('visibilitychange', save)
    return () => {
      cancelled = true
      delete window.dripFlush
      window.clearInterval(id)
      window.removeEventListener('beforeunload', warn)
      window.removeEventListener('pagehide', save)
      window.removeEventListener('drip-flush', save)
      document.removeEventListener('visibilitychange', save)
    }
  }, [studio, speed, off])
  useEffect(() => {
    sync = () => {
      if (faulted) setOff('fault')
    }
    sync()
    return () => { sync = undefined }
  }, [studio])
  useEffect(() => {
    document.title = studio.spec.name + ' — Drip'
  }, [studio.spec.name])
  useEffect(() => {
    if (!notice.text || notice.sticky) return
    const t = window.setTimeout(() => message(''), notice.quick ? 2500 : 3200)
    return () => clearTimeout(t)
  }, [notice])
  // Space holds the hand tool, unless Tab has moved to a button since the
  // pointer was last used. Then Space presses that button as usual.
  const tabbed = useRef(false)
  // A shortcut immediately after closing a dialog or finishing an
  // export must see the same busy state as the visible controls.
  const press = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (opener.current) cancelOpen()
      close()
      if (!comparing) setCompact(false)
      return
    }
    if (e.key === 'Tab') tabbed.current = true
    if (typing(e.target as Element) || busy || drawing.current) return
    const key = e.key.toLowerCase(),
      mod = e.metaKey || e.ctrlKey
    if (mod && key === 'n') menu('new')
    else if (mod && key === 's') saveProject()
    else if (open && modals.includes(open.id)) return
    else if (mod && key === 'z') e.shiftKey ? redo() : undo()
    else if (mod && key === 'y') redo()
    else if (open) return
    else if (key === ' ' && !(tabbed.current && document.activeElement instanceof HTMLButtonElement)) {
      // Hold the repeats too, or a button clicked earlier presses itself.
      if (!e.repeat) setSpace(true)
    } else if (key === '[' || key === ']') {
      const step = tool === 'mask' || (tool === 'paint' && brush.shape === 'rigger')
        ? 1 : Math.max(1, Math.round(brush.size / 12))
      size(brush.size + (key === '[' ? -step : step))
    }
    else if (
      !mod &&
      brush.medium === 'oil' &&
      /^Digit[1-5]$/.test(e.code) &&
      (tool === 'paint' || tool === 'smudge')
    ) {
      const i = Number(e.code.at(-1)) - 1
      if (tool === 'smudge' && brush.target !== 'wash' && smearOrder[i]) change(smearMode(smearOrder[i]))
      else if (tool === 'paint' && e.shiftKey) change(selectPreset(i))
      else if (tool === 'paint') change({ shape: 'knife', blade: bladeOrder[i] })
    } else if (key === '0') setView(fit)
    else if (key === '=' || key === '+') zoom(1.25)
    else if (key === '-') zoom(0.8)
    else if (key === '?') menu('help')
    else if (key === 'r' && !mod && !e.repeat && (brush.dirty || pickupOnly(brush))) rinse(true)
    else if (key === 'v' && !mod && !e.repeat) showWater(!studio.wetMap)
    else if (!mod && tools.some((t) => t[3].toLowerCase() === key))
      selected(tools.find((t) => t[3].toLowerCase() === key)![0])
    else return
    e.preventDefault()
  }
  const release = (e: KeyboardEvent) => {
    if (e.key !== ' ' || !space) return
    e.preventDefault()
    setSpace(false)
  }
  const point = (e: PointerEvent) => {
    tabbed.current = false
    const target = e.target
    if (!open || modals.includes(open.id) || !(target instanceof Element) ||
        target.closest('.panel') || open.opener?.contains(target)) return
    // Swatches are part of Next stroke. In the drawer, removing the inline
    // preview mid-press would also move controls and disrupt touch scrolling.
    if (comparing && target.closest(compact ? '.inspector' : '.palette .swatches')) return
    // Popovers let the same press pick a swatch, start a slider or switch
    // tools. Pressing the artwork only dismisses, never deposits paint.
    close()
    if (target.closest('.surface')) {
      e.preventDefault()
      e.stopPropagation()
    }
  }
  const blur = () => setSpace(false)
  useWindowEvent('keydown', press)
  useWindowEvent('keyup', release)
  useWindowEvent('pointerdown', point, true)
  useWindowEvent('blur', blur)
  useWindowEvent('resize', () => {
    const folded = !!document.querySelector('.inspector-trigger')?.getClientRects().length
    if (comparing && folded) setCompact(true)
    else if (compact && !folded) setCompact(false)
  })
  // On a small screen the paint controls open over the canvas. Focus moves
  // in when they open from the keyboard and back to the button as they close.
  useLayoutEffect(() => {
    if (comparing) return // The comparison handles its own focus across layout changes.
    const aside = document.querySelector('.inspector')!
    if (compact && tabbed.current) aside.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    else if (!compact && aside.contains(document.activeElement))
      document.querySelector<HTMLElement>('.inspector-trigger')?.focus({ preventScroll: true })
  }, [compact])

  function native(e: Event) {
    if (busy || drawing.current) return
    const command = (e as CustomEvent<string>).detail
    switch (command) {
      case 'new':
      case 'help':
      case 'replay':
        menu(command)
        break
      case 'save':
        saveProject()
        break
      case 'png':
        menu('export')
        break
      case 'undo':
      case 'redo':
        // ⌘Z that the page leaves alone, in a dialog or a text field,
        // still reaches the Mac menu and arrives here.
        if (!(open && modals.includes(open.id)) && !typing(document.activeElement)) moveHistory(command)
        break
      case 'in':
        zoom(1.25)
        break
      case 'out':
        zoom(0.8)
        break
      case 'fit':
        setView(fit)
        break
    }
  }
  function load(e: Event) {
    const { source, name } = (e as CustomEvent<{ source: string; name: string }>).detail
    setImports(queue => [...queue, new File([source], name)])
  }
  // Left to the browser, a dropped file replaces the studio page.
  function over(e: DragEvent) {
    e.preventDefault()
  }
  function drop(e: DragEvent) {
    e.preventDefault()
    const f = e.dataTransfer?.files[0]
    if (!f || busy || drawing.current) return
    if (f.type.startsWith('image/')) addReference(f)
    else if (/\.(drip|json)$/i.test(f.name) || f.type === 'application/json') confirmOpen(f)
  }
  useWindowEvent('drip-command', native)
  useWindowEvent('drip-open', load)
  useEffect(() => { window.webkit?.messageHandlers?.importsReady?.postMessage('ready') }, [])
  // Do not drop Finder requests during startup, a pen stroke, or a slow
  // restore. Each import goes through the normal save-before-switch path.
  useEffect(() => {
    if (!imports.length || busy || drawing.current || opener.current || (open && modals.includes(open.id))) return
    setImports(queue => queue.slice(1))
    confirmOpen(imports[0])
  })
  useWindowEvent('dragover', over)
  useWindowEvent('drop', drop)
  function confirmOpen(file: File) {
    return switchPainting(file)
  }
  // A temporarily busy database at launch needn't strand this session.
  // Reconnect without replacing anything the artist has started meanwhile.
  const [retrying, setRetrying] = useState(false)
  async function retryStorage() {
    if (retrying || faulted) return
    setRetrying(true)
    try {
      await library.migrate()
      if (!faulted) {
        setOff('')
        message('Storage reconnected. Find saved work in My paintings.')
      }
    } catch {
      message('Storage is still unavailable. Save a project copy for now.')
    } finally {
      setRetrying(false)
    }
  }
  async function showGallery() {
    if (drawing.current || busy) return
    close()
    wait('Finding paintings…')
    try {
      await studio.live?.ready()
      if (studio.log.length || currentCard(studio) || changed.current) await persist(false, true)
      menu('gallery')
    } finally {
      wait('')
    }
  }
  async function saveProject(stay = false) {
    try {
      await studio.live?.ready()
      const file = await saveCopy(JSON.stringify(studio.project), studio.spec.name, importedFrom(studio))
      if (!file) return
      if (!stay) close()
      if (!window.webkit?.messageHandlers?.save) message('Downloaded ' + file)
    } catch {
      message('Unable to save this Drip project', true)
    }
  }
  // Switch without a prompt once this painting has committed. On failure
  // keep it on screen unless the artist deliberately moves on.
  async function switchPainting(to: Destination, discard = false) {
    if (drawing.current || busy || opener.current) return
    close()
    const controller = (opener.current = new AbortController())
    const { signal } = controller
    advance.current = false
    wait('Opening painting…')
    try {
      if (!discard) await studio.live?.ready()
      signal.throwIfAborted()
      if (!discard && (studio.log.length || currentCard(studio) || changed.current)) {
        if (!await persist(false, true)) {
          if (!signal.aborted) {
            setOpening(to)
            menu('replace')
          }
          return
        }
      }
      signal.throwIfAborted()
      const options = {
        accelerate, signal,
        progress: (f: number) => signal.aborted || wait('Restoring painting · ' + Math.floor(f * 100) + '%'),
      }
      let next: Studio
      if (typeof to === 'number') {
        const saved = await library.read(to)
        if (!saved) throw Error('Painting removed')
        next = await openLocal(saved, options)
      } else if (to instanceof File) {
        const project = JSON.parse(await to.text())
        if (exampleFor(to)) project.undoStart = project.log.length
        next = await restore(project, options)
      } else {
        next = new Studio(to)
      }
      signal.throwIfAborted()
      setView(fit)
      selected('paint')
      setCompact(false)
      setStudio(next)
      // Built-in studies can animate and be explored freely. Make a
      // gallery copy on the first edit. Imported documents save on open.
      const study = to instanceof File ? exampleFor(to) : undefined
      if (to instanceof File && !study) {
        importedFrom(next, to.name)
        message('Opened a copy. The original file stays unchanged.')
      }
      setExample(study)
      untouchedExample.current = !!study
      tried.current = undefined
      flowed.current = false
      changed.current = to instanceof File && !study
    } catch {
      if (!signal.aborted) message('Unable to open this painting. Your current painting is unchanged.', true)
    } finally {
      if (opener.current === controller) {
        opener.current = undefined
        wait('')
      }
    }
  }
  function cancelOpen() {
    opener.current?.abort()
    if (rebuilding) return
    opener.current = undefined
    wait('')
  }
  async function share(file: File, retry = false) {
    const result = await shareImage(file)
    if (result === 'done') close()
    else {
      setPrepared({ file, retry: result === 'tap' && !retry })
      menu('share')
    }
  }
  async function exportPainting(sharing = false, type = format) {
    close()
    wait('Preparing image…')
    advance.current = false
    let file: Blob | undefined
    try {
      file = await exportImage(studio, printScale, type, (p) => {
        wait(p < 1 ? 'Rendering image · ' + Math.floor(p * 100) + '%' : 'Finishing image…')
      })
      const filename = studio.spec.name + '.' + type
      if (sharing) await share(new File([file], filename, { type: file.type }))
      else {
        await download(file, filename)
        if (!window.webkit?.messageHandlers?.save) feedback('Sent ' + filename + ' to browser downloads')
      }
    } catch (error) {
      console.warn(error)
      if (type === 'jpg' && !file) {
        setFailedJPEG({ sharing, size: width * printScale + ' × ' + height * printScale })
        menu('export')
      } else message(file ? 'Couldn’t save this image. Try again.' : 'Couldn’t export at this size. Try a smaller image.', true)
    } finally {
      wait('')
    }
  }
  async function addReference(f: File) {
    const src = URL.createObjectURL(f),
      image = new window.Image()
    image.src = src
    try {
      await image.decode()
      if (reference) URL.revokeObjectURL(reference.src)
      setReference({ src, opacity: defaultReferenceOpacity, overlay: false, grayscale: false })
      setView(fit)
      close()
    } catch {
      URL.revokeObjectURL(src)
      message('Could not load this image', true)
    }
  }
  const removeReference = () => {
    if (reference) URL.revokeObjectURL(reference.src)
    setReference(undefined)
    setView(fit)
    close()
  }
  const { name, width, height } = studio.spec
  const scales = printScales(width, height)
  const printScale = scales.includes(Number(density)) ? Number(density) : 1
  const tilt = studio.tilt,
    handle = tiltHandle(tilt)
  const effectiveSpeed = studio.future.length && wet ? 0 : speed
  const oil = brush.medium === 'oil'
  const pickup = tool === 'paint' && pickupOnly(brush)
  const settingOil = oil && tool === 'dry'
  // Scrape temporarily borrows a knife. Returning to paint or bristles
  // should bring the artist back to the tip they were working with.
  const hasTip = tool === 'paint' || tool === 'smudge'
  const defaultTip = ['tube', 'spray', 'stipple', 'rigger'].includes(brush.shape) ? 'round' : brush.shape
  const smudgeTip = oil && brush.scrape ? 'knife' : smudgeTips.current[brush.medium] ?? defaultTip
  const activeBrush = useMemo<Brush>(() => {
    if (!hasTip) return { ...brush, shape: 'round', power: brush.strength }
    return tool === 'smudge' ? { ...brush, shape: smudgeTip } : brush
  }, [hasTip, brush, tool, smudgeTip])
  // What the Erase tool would use now, for the eraser end of a pen.
  const eraserStrength = tool === 'erase' ? brush.strength : forces.current.erase ?? toolStrength('erase')
  const eraser: Brush = {
    ...brush,
    shape: 'round',
    size: tool === 'erase' ? brush.size : sizes.current[brush.medium].erase,
    strength: eraserStrength,
    power: eraserStrength,
  }
  const masked = studio.current.layer.masked
  const { light, paper, oilLoad } = studio
  const stain = !pickupOnly(brush) ? studio.carryColor(brush) : undefined
  // Read the small cross-section already saved at lift. No canvas sampling
  // or preview strokes while the pen is moving.
  const pigmentTip = useMemo(() => stain && pigmentStrip(stain, brush.shape), [stain, brush.shape])
  const compareLabel = pickup ? 'Compare strokes' : tipLabel(brush.shape)
  const compareControl = (pickup ? oilLoad : pigmentTip) && (
    <Btn className="compare-rinse" label={compareLabel + ' · Compare before and after rinse'}
      hint={(pigmentTip?.description ?? 'Picked up oil') + '. Preview both strokes without rinsing.'}
      expanded={comparing} controls={comparing ? 'panel-pigment' : undefined} onClick={show('pigment')}>
      {compareLabel}
      {pigmentTip?.strip}
      <Icon i={ChevronRight} size={14} />
    </Btn>
  )
  const setAside = pickup ? !oilLoad && studio.residue && 'Pigment' :
    !stain && brush.dirty && (studio.residue || oilLoad) && (oil && !oilLoad ? 'Watercolor' : 'Oil')
  const cleanTip = brush.shape === 'knife' ? 'Clean blade' : brush.shape === 'tube' ? 'Clean tube' : 'Clean brush'
  const rinseHint = setAside ? 'Remove the pigment set aside from your last stroke' :
    pickup ? 'Empty the paint on the bristles' : 'Remove carried pigment before the next stroke'
  const rinseControl = (
    <Btn label="Rinse brush" className="rinse" icon={GlassWater} size={15} shortcut="R"
      hint={rinseHint} onClick={() => rinse(true)} disabled={!studio.residue && !oilLoad && !studio.live?.blocked}>
      Rinse
    </Btn>
  )
  const strokePreview = useCallback((shape = brush.shape) => {
    if (!pickupOnly(brush) || !hasBristles(shape))
      return preview(shape, brush.color, brush.medium, brush.load ? brush : { ...brush, load: defaultBrush.load },
        light, paper, undefined, stain)
    if (oilLoad)
      return preview(shape, brush.color, brush.medium, { ...brush, pickupOnly: true }, light, paper, oilLoad)
    // A neutral shape sample for an empty tip, with no palette or split tint.
    return preview(shape, '#8d929a', 'oil', { ...brush, load: 54, split: undefined, metallic: false }, light, paper)
  }, [brush, light, paper, oilLoad, stain])
  const availableOil =
    oil && studio.current.visible && canSetOil(studio.current.layer)
  const setLayerOil = () => {
    if (!availableOil || drawing.current) return
    // Setting the whole layer would also release cells under masking fluid.
    if (studio.current.layer.masked) {
      message('Peel the mask or switch layers before setting oil')
      return
    }
    done({ kind: 'setOil' })
    message('Oil set on ' + studio.current.name + ' · Undo to rework it')
  }
  const split = (color?: string) => {
    if (color) secondary.current = color
    change({ split: color })
  }
  // Keep the pairs actually used in this painting, including after reload.
  // Intermediate slider positions never displace a painted recipe.
  const pairs = useMemo(() => {
    const pairs: Brush[] = []
    if (!oil || tool !== 'paint') return pairs
    for (let i = studio.log.length - 1; i >= 0 && pairs.length < 3; i--) {
      const c = studio.log[i].command
      if (c.kind !== 'stroke' || c.tool !== 'paint' || c.brush.medium !== 'oil' || !c.brush.split || pickupOnly(c.brush)) continue
      const b = c.brush
      if (!pairs.some(p => p.color === b.color && p.split === b.split && p.balance === b.balance))
        pairs.push(b)
    }
    return pairs
  }, [oil, tool, studio, studio.log.length, studio.log.at(-1)])
  const toolButton = ([id, label, icon, key]: ToolButton) => {
    const setOil = oil && id === 'dry'
    const name = setOil ? 'Set oil' : label
    const hint = name + ' · ' + (setOil ? 'Harden wet oil under the brush' : toolHints[id])
    return (
      <Btn
        label={setOil ? 'Set oil under brush' : label}
        hint={hint}
        tooltip
        icon={icon}
        size={21}
        active={space ? id === 'pan' : tool === id}
        className={'tool-' + id}
        shortcut={key}
        onClick={(e) => {
          selected(id)
          if ((e as PointerEvent).pointerType === 'touch' || matchMedia('(pointer: coarse)').matches ||
              document.querySelector('.inspector-trigger')?.getClientRects().length)
            feedback(hint)
        }}
      />
    )
  }
  const undoEntry = studio.history.at(-1)?.entry
  const redoEntry = studio.future.at(-1)?.entry
  const source = lastSource === 'Pen' || lastSource === 'Manual' ? lastSource :
    pressure.mode === 'auto' ? lastSource ?? 'Auto' :
      (pressure.mode === 'fixed' ? 'Fixed' : 'Speed') + ' · ' + pressure.firmness + '%'
  const header = (
    <header>
      <div class="header-left">
        <img class="brand" src="./mark.png?v=4" alt="Drip" />
        <div class="rule" />
        <div ref={file} class="file">
          <Btn label="Painting menu" onClick={show('file')}>
            <span>{name}</span>
            <Chevron />
          </Btn>
        </div>
      </div>
      <div class="header-center">
        <Btn
          label="Undo"
          hint={undoEntry && 'Undo ' + actionName(undoEntry.command)}
          icon={Undo2}
          size={20}
          onClick={undo}
          shortcut="⌘Z"
          disabled={!studio.history.length}
        />
        <Btn
          label="Redo"
          hint={redoEntry && 'Redo ' + actionName(redoEntry.command)}
          icon={Redo2}
          size={20}
          onClick={redo}
          shortcut="⇧⌘Z"
          disabled={!studio.future.length}
        />
        <div class="rule" />
        <Btn label="Zoom out" icon={Minus} size={17} onClick={() => zoom(0.8)} />
        <Btn className="zoom" label="Actual pixels" onClick={() => zoom(1 / (scale * view.zoom))}>
          {Math.round(scale * view.zoom * 100)}%
        </Btn>
        <Btn label="Zoom in" icon={Plus} size={17} onClick={() => zoom(1.25)} />
        <Btn label="Fit canvas" className="fit" icon={Maximize} size={17} onClick={() => setView(fit)} shortcut="0" />
      </div>
      <div class="header-right">
        <Btn icon={Image} label="Reference" onClick={show('reference')} active={!!reference}>
          <span>Reference</span>
        </Btn>
        <Btn icon={Clapperboard} label="Timelapse" className="timelapse" onClick={show('replay')}>
          <span>Timelapse</span>
          <i class="record-dot" />
        </Btn>
        <Btn icon={ArrowDownToLine} label="Export" hint="Export a PNG or JPEG image" className="export" onClick={show('export')}>
          <span>Export</span>
        </Btn>
      </div>
    </header>
  )
  // Keep the drawer comparison next to its swatches in the tab order.
  // On a narrow screen they also scroll together.
  const drawerComparison = comparing && compact && !pickup
  const popup = open && (
    <Panel key={open.id} open={open} title={titles[open.id]} close={close} modal={modals.includes(open.id)}>
      {contents(open.id)}
    </Panel>
  )
  const inspector = (
    <aside
      class={'inspector' + (compact ? ' expanded' : '') + (oil ? ' oil-inspector' : '')}
      aria-label="Paint controls"
    >
      <div class="card brush-settings">
        <Choice
          label="Paint medium"
          options={[
            ['watercolor', 'Watercolor'],
            ['oil', 'Oil'],
          ]}
          value={brush.medium}
          set={(medium) => selected(tool === 'smudge' ? 'smudge' : 'paint', medium)}
        />
        {masked && (
          <button class="secondary peel" onClick={() => act({kind: 'peel'})}>Peel mask</button>
        )}
        {tool === 'sample' ? (
          <>
            <Choice
              label="Pick from canvas"
              options={[['paint', 'Paint'], ['appearance', 'Appearance']]}
              value={pickMode}
              set={setPickMode}
            />
            <p class="smudge-hint">
              {pickMode === 'paint' ? 'Reload the pigment and finish under the tip.' : 'Match the visible color, including light and shadow.'}
            </p>
          </>
        ) : tool === 'pan' ? (
          <p class="smudge-hint">Drag to pan. Pinch to zoom. Use Fit canvas to see the whole painting.</p>
        ) : (
          <>
            <div class="brush-select">
              {hasTip ? (
                <Btn label={'Brush · ' + brushes[activeBrush.shape]} onClick={show('brush')}>
                  {tool === 'paint' && open?.id !== 'light' && (
                    <BrushPreview
                      className={brushes[activeBrush.shape].length > 7 ? 'compact-preview' : ''}
                      draw={strokePreview}
                      drawing={drawing}
                    />
                  )}
                  <span>{brushes[activeBrush.shape]}</span>
                  <Chevron />
                </Btn>
              ) : (
                <span class="utility-tip">{settingOil ? 'Set oil' : tools.find(([id]) => id === tool)?.[1]} · Round</span>
              )}
              <Btn
                label="Brush settings"
                icon={SlidersHorizontal}
                onClick={show('tuning')}
                active={(tool === 'paint' && brush.dirty && !pickup) || brush.smooth > 0}
              />
            </div>
            {oil && tool === 'paint' && <OilRack brush={brush} change={change} />}
            <div class="pressure-row">
              <Btn label="Brush pressure" hint="Test pressure or choose Fixed for an even stroke" onClick={show('pressure')}>
                Pressure
                <span>{source}</span>
                <Chevron />
              </Btn>
              {oil && tool === 'paint' && (
                <Btn label="Oil paint tips" icon={CircleHelp} size={16} onClick={show('oilHelp')}
                  expanded={open?.id === 'oilHelp'} controls={open?.id === 'oilHelp' ? 'panel-oilHelp' : undefined}>Tips</Btn>
              )}
            </div>
            <Range
              label="Size"
              hint={footprintLabel(activeBrush, tool, pressure.firmness / 100, scale * view.zoom) +
                ' at ' + pressure.firmness + '% pressure. Open Pressure to try a stroke.'}
              cubic
              defaultValue={tool === 'paint' && brush.shape === 'rigger' ? 7 : toolSizes[tool]}
              value={brush.size}
              unit="px"
              min={1}
              max={350}
              set={showSize}
            />
            {tool === 'mask' ? (
              <p class="smudge-hint">Cover highlights, then wash over them. Let the wash dry before peeling for crisp edges.</p>
            ) : settingOil ? (
              <p class="smudge-hint">
                Brush over wet oil to set just that area. Use Set oil to fix the entire layer.
              </p>
            ) : tool === 'wet' ? (
              <>
                <Range
                  label="Water"
                  defaultValue={defaultBrush.water}
                  value={brush.water}
                  set={(water) => change({ water })}
                />
                <p class="smudge-hint">{studio.wetMap
                  ? 'Tilt to steer. Pause to stop flow.'
                  : 'Wet color keeps flowing. Tilt to steer it or pause the clock.'}</p>
              </>
            ) : tool === 'blow' || tool === 'dry' || tool === 'erase' ? (
              <>
                <Range
                  label={tool === 'blow' ? 'Airflow' : 'Strength'}
                  defaultValue={toolStrength(tool)}
                  min={1}
                  value={brush.strength}
                  set={(strength) => change({ strength })}
                />
                <p class="smudge-hint">
                  {tool === 'blow' ? 'Push standing water. Tap to blow it outward or drag to steer it.' :
                    tool === 'dry' ? 'Dry the wash where you brush. Cut a running drip off from its source.' :
                      'Take paint back to clean paper. Lower Strength to thin it with each pass.'}
                </p>
              </>
            ) : tool === 'lift' ? (
              <>
                <Range
                  label="Strength"
                  defaultValue={toolStrength(tool)}
                  min={1}
                  value={brush.strength}
                  set={(strength) => change({ strength })}
                />
                <p class="smudge-hint">{studio.wetMap
                  ? 'Blot wet color. Rewet dry stains.'
                  : 'Blot wet pigment. Rewet dry stains first. Oil stays put.'}</p>
              </>
            ) : tool === 'smudge' ? (
              <>
                <Range
                  label="Strength"
                  defaultValue={toolStrength(tool)}
                  min={1}
                  value={brush.strength}
                  set={(strength) => change({ strength })}
                />
                {!(oil && brush.scrape) && (
                  <Choice
                    label="Smudge target"
                    options={[['both', 'Both'], ['wash', 'Wash'], ['oil', 'Oil only']]}
                    value={brush.target ?? 'both'}
                    set={(target) => change({ target })}
                  />
                )}
                {oil && brush.target !== 'wash' ? (
                  <SmudgeModes brush={brush} change={change} />
                ) : (
                  <p class="smudge-hint">
                    {brush.target === 'oil' ? 'Pull wet oil. Set oil stays in place.' :
                      brush.target === 'wash' ? 'Pull the wash across oil. Rewet a stain to move more pigment.' :
                        'Blend the wash and wet oil. Set oil stays in place.'}
                  </p>
                )}
              </>
            ) : (
              <>
                {oil ? (
                  <Range
                    label="Thickness"
                    hint={oilHints.thickness}
                    defaultValue={defaultBrush.thickness}
                    value={brush.thickness}
                    set={(thickness) => change({ thickness })}
                  />
                ) : (
                  <Range
                    label="Water"
                    defaultValue={defaultBrush.water}
                    value={brush.water}
                    set={(water) => change({ water })}
                  />
                )}
                <Range
                  label={oil ? 'Load' : 'Pigment'}
                  hint={oil ? oilHints.load : 'More pigment gives a stronger color.'}
                  defaultValue={defaultBrush.load}
                  value={brush.load}
                  min={oil && hasBristles(brush.shape) ? 0 : 1}
                  valueText={pickup ? 'Pickup only' : undefined}
                  set={(load) => change({ load })}
                />
                {oil && brush.shape === 'knife' && (
                  <>
                    <Range
                      label="Roll"
                      hint={oilHints.roll}
                      defaultValue={defaultBrush.roll!}
                      value={brush.roll}
                      min={-100}
                      set={(roll) => change({ roll })}
                    />
                    <Range
                      label="Tip lift"
                      hint={oilHints.lift}
                      defaultValue={defaultBrush.lift!}
                      value={brush.lift}
                      set={(lift) => change({ lift })}
                    />
                  </>
                )}
              </>
            )}
            {(tool === 'wet' || tool === 'lift') && wetnessControls()}
          </>
        )}
      </div>
      <div class="card palette">
        {pickup ? (
          <>
            <PickupStatus brush={brush} load={studio.oilLoad} />
            <div class="brush-load">
              {compareControl ?? (setAside && <span>{setAside} set aside</span>)}
              {rinseControl}
            </div>
          </>
        ) : (
          <>
            <div class={oil ? 'oil-colors' : ''}>
              <Btn label="Choose color" className="color-name" onClick={show('color')}>
                <ColorDab color={brush.color} drawing={drawing} />
                <span>{colorName(brush.color)}</span>
                {!oil && <i class="color-wheel" />}
              </Btn>
              {oil && (
                <Btn label="Split load" className="split-load" active={!!brush.split} onClick={(e) => {
                  if (tool !== 'paint') selected('paint')
                  show('split')(e)
                }}>
                  {brush.split ? <ColorDab color={brush.split} drawing={drawing} /> : <i class="color-wheel" />}
                  Split
                </Btn>
              )}
            </div>
            {brush.dirty && !pickupOnly(brush) && (
              <div class="brush-load">
                {compareControl ?? (setAside
                  ? <span title="Switch back before painting to use the retained pigment.">{setAside} set aside</span>
                  : <span>{cleanTip}</span>)}
                {rinseControl}
              </div>
            )}
            {oil && tool === 'paint' && (!!pairs.length || brush.split) && (
              <div class="pairs" role="group" aria-label="Recent split loads">
                {pairs.map((b) => (
                  <Btn
                    label={colorName(b.color) + ' + ' + colorName(b.split!) + ' · ' + (b.balance ?? 32) + '%'}
                    active={b.color === brush.color && b.split === brush.split && b.balance === brush.balance}
                    onClick={() => {
                      secondary.current = b.split!
                      change({ color: b.color, split: b.split, balance: b.balance })
                    }}
                  >
                    <i style={{ background: 'linear-gradient(105deg,' + b.color + ' ' + (100 - (b.balance ?? 32)) + '%, ' + b.split + ' 0)' }} />
                  </Btn>
                ))}
                {brush.split && <>
                  <Btn label="Swap split colors" icon={ArrowLeftRight} size={16} onClick={() => {
                    secondary.current = brush.color
                    change({ color: brush.split, split: brush.color, balance: 100 - (brush.balance ?? 32) })
                  }} />
                  <Btn label="Clear split" icon={X} size={16} onClick={() => split()} />
                </>}
              </div>
            )}
            {drawerComparison && popup}
            <div class="swatches" role="group" aria-label="Palette colors">
              {paints.map(([label, c]) => (
                <button
                  aria-label={label}
                  title={label}
                  aria-pressed={c === brush.color}
                  onClick={() => {
                    choose(c)
                    if (!comparing) setCompact(false)
                  }}
                  style={{ '--pigment': c }}
                >
                  <img src={dab(c)} alt="" />
                </button>
              ))}
            </div>
          </>
        )}
        <div class={oil ? 'oil-finish' : ''}>
          {pickup ? (
            <Btn label="Reload palette paint" size={16} icon={Paintbrush}
              onClick={() => change({ load: defaultBrush.load })}>Reload</Btn>
          ) : <Switch
            icon={Sparkles}
            label="Metallic"
            value={brush.metallic}
            set={(metallic) => {
              if (tool === 'paint') change({ metallic })
              else selected('paint', brush.medium, { metallic })
            }}
          />}
          {oil && (
            <Btn label="Set oil" icon={Sun} size={16} disabled={!availableOil} onClick={setLayerOil}>
              Set oil
            </Btn>
          )}
        </div>
        {brush.metallic && !pickup && <p class="hint">Move the lamp in Light to see it shine.</p>}
      </div>
      <Btn label="Layers" className="card layers-trigger" icon={Layers3} size={20} onClick={show('layers')}>
        Layers <span>{studio.sheets.length}</span>
        <Icon i={ChevronRight} size={16} />
      </Btn>
    </aside>
  )
  const dock = (
    <div class="dock card">
      <Btn label="Paper surface" onClick={show('paper')}>
        <img alt="" src={paperIcon(studio.paper)} />
        <span>{papers[studio.paper].name}</span>
        <Chevron />
      </Btn>
      <div class="rule" />
      <Btn label="Canvas tilt" onClick={show('tilt')}>
        <i class="level">
          <b style={{ left: 50 + handle.x * 40 + '%', top: 50 + handle.y * 40 + '%' }} />
        </i>
        <span>
          Tilt <em>{tiltDegrees(tilt)}°</em>
        </span>
        <Chevron />
      </Btn>
      <div class="rule" />
      <Btn
        label="Drying time"
        hint={(studio.wetMap ? wetnessScope + '. ' : '') +
          (wet && studio.future.length && speed ? 'Water paused for Redo. Resuming clears Redo.' : 'Drying time · Pause or speed up water')}
        className={wet ? 'running' : ''}
        icon={studio.wetMap ? Droplet : effectiveSpeed ? Gauge : CirclePause}
        active={!!studio.wetMap}
        size={20}
        onClick={show('time')}
      >
        <span class={studio.wetMap ? 'wetness-clock' : ''}>
          {studio.wetMap && effectiveSpeed > 0 && 'Drying '}
          {effectiveSpeed ? (wet && rate ? '≈' + rate : effectiveSpeed) + '×' : 'Paused'}
          {studio.wetMap && <bdi class="wetness-layer">Wetness · {hiddenGuide ?? studio.current.name}</bdi>}
        </span>
        <Chevron />
      </Btn>
      <div class="rule" />
      <Btn label="Lighting" icon={LampDesk} size={20} onClick={show('light')}>
        <span>Light</span>
        <Chevron />
      </Btn>
    </div>
  )
  function contents(id: Popup) {
    switch (id) {
      case 'file':
        return (
          <>
            <Item icon={FilePlus2} onClick={() => menu('new')} shortcut="⌘N">
              New painting
            </Item>
            <Item icon={Pencil} onClick={() => menu('rename')}>
              Rename
            </Item>
            <Item icon={FolderOpen} onClick={() => projectInput.current?.click()}>
              Open project…
            </Item>
            <Item icon={Images} onClick={showGallery}>
              <span>My paintings<small>{off || unsaved ? 'On this device' : 'Autosaves on this device'}</small></span>
            </Item>
            <Item icon={Save} onClick={() => saveProject()} shortcut="⌘S">
              <span>Save project copy…<small>Editable .drip file</small></span>
            </Item>
            <hr />
            <Item icon={Trash2} onClick={() => done({ kind: 'clear' })}>
              Clear active layer
            </Item>
            <hr />
            <Item icon={Images} onClick={() => menu('examples')}>
              Examples
            </Item>
            <Item icon={BookOpen} onClick={() => menu('help')}>
              Studio guide
            </Item>
            <small class="file-meta">
              {width} × {height} px · 300 dpi
              {offline && <><br />{offline}</>}
            </small>
          </>
        )
      case 'new':
        return (
          <NewPainting
            hasWork={studio.log.length > 0}
            save={() => saveProject(true)}
            create={(spec: Spec) => switchPainting(spec)}
          />
        )
      case 'gallery':
        return <Gallery current={currentCard(studio)} open={card => {
          // Replaying the sheet already on screen would discard its Undo
          // history and zoom. A newer revision in another tab can still open.
          const active = currentCard(studio)
          if (active?.id === card.id && active.revision >= card.revision) close()
          else switchPainting(card.id)
        }} />
      case 'replace':
        return (
          <div class="new-form">
            <p>Drip couldn’t save “{name}”. If you continue, you could lose your latest changes.</p>
            <button class="primary" onClick={() => saveProject(true)}>Save a project copy</button>
            <button class="secondary" onClick={close}>Keep painting</button>
            <button class="gallery-delete" onClick={() => opening && switchPainting(opening, true)}>Continue anyway</button>
          </div>
        )
      case 'rename':
        return (
          <TextField
            text={name}
            apply={(v) => {
              studio.spec.name = v
              update()
              close()
            }}
          />
        )
      case 'examples':
        return (
          <>
            {examples.map((e) => (
              <Item
                onClick={() => {
                  if (!busy && !drawing.current) confirmOpen(exampleFile(e))
                }}
              >
                <span>
                  {e.name}
                  <small>{e.hint}</small>
                </span>
              </Item>
            ))}
            <p class="hint">The strokes stay editable. Choose Timelapse to see the order they were laid down.</p>
          </>
        )
      case 'brush':
        return (
          <>
            {(Object.keys(brushes) as Shape[])
              .filter((s) => (oil ? s !== 'wash' && s !== 'rigger' : !['knife', 'stipple', 'tube', 'spray'].includes(s)))
              .filter((s) => tool !== 'smudge' || !['tube', 'spray', 'stipple', 'rigger'].includes(s))
              .map((shape) => (
                <Item
                  selected={activeBrush.shape === shape}
                  onClick={() => {
                    if (tool === 'smudge') {
                      smudgeTips.current[brush.medium] = shape
                      change({ scrape: false })
                    } else if ((shape === 'rigger') !== (brush.shape === 'rigger')) {
                      const entering = shape === 'rigger'
                      diameters.current[entering ? 'regular' : 'rigger'] = brush.size
                      change({ shape, size: diameters.current[entering ? 'rigger' : 'regular'] })
                    } else change({ shape })
                    close()
                  }}
                >
                  <img src={strokePreview(shape)} alt="" />
                  {brushes[shape]}
                </Item>
              ))}
          </>
        )
      case 'pressure':
        return <PressurePanel brush={activeBrush} tool={tool} scale={scale * view.zoom} settings={pressure} set={next => {
          setPressure(next)
          setLastSource(undefined)
        }} range={fingerRange} />
      case 'oilHelp':
        return <OilHelp brush={brush} />
      case 'pigment':
        // Keyboard Undo can remove the last load while the panel stays open.
        return compareControl
          ? <PigmentComparison brush={tool === 'paint' ? brush : { ...brush, size: sizes.current[brush.medium].paint }}
              light={light} paper={paper} stain={stain} load={oilLoad} />
          : <p class="hint">{pickup ? 'The bristles are empty.' : 'No retained pigment will mix into the next stroke.'}</p>
      case 'tuning':
        return (
          <>
            <Switch label="Draw with pen only" value={penOnly} set={choosePen} />
            {penOnly && <p class="hint">Use fingers to pan and zoom.</p>}
            {oil && tool === 'paint' && (
              <>
                <BrushPreview className="oil-preview" alt="Stroke preview" draw={strokePreview} drawing={drawing} />
                <OilSettings brush={brush} change={change} />
              </>
            )}
            {tool === 'paint' && <>
              {!pickup && (
                <div class="dirty-brush">
                  <Switch
                    label="Dirty brush"
                    value={brush.dirty}
                    set={(dirty) => {
                      rinse()
                      change({ dirty })
                    }}
                  />
                  <p class="hint">Carry wet color into the next stroke, even after changing colors. Rinse for a clean start.</p>
                </div>
              )}
              {!oil && (
                <>
                  <Range
                    label="Granulation"
                    defaultValue={defaultBrush.granulation!}
                    value={brush.granulation}
                    set={(granulation) => change({ granulation })}
                  />
                  {brush.granulation !== 0 && (
                    <Range
                      label="Grain density"
                      defaultValue={defaultBrush.grainDensity!}
                      value={brush.grainDensity}
                      set={(grainDensity) => change({ grainDensity })}
                    />
                  )}
                  <p class="hint">Granulation settles pigment into the paper as it dries.</p>
                </>
              )}
              <hr />
            </>}
            <Range
              label="Pulled string"
              defaultValue={defaultBrush.smooth}
              value={brush.smooth}
              valueText={brush.smooth === 0 ? 'Direct' : undefined}
              set={(smooth) => change({ smooth })}
            />
          </>
        )
      case 'split':
        return (
          <>
            <BrushPreview
              className="oil-preview"
              alt="Split paint preview"
              draw={strokePreview}
              drawing={drawing}
            />
            <ColorChooser split color={brush.split ?? secondary.current} set={split} />
            <Range
              label="Second color"
              defaultValue={defaultBrush.balance!}
              min={5}
              max={95}
              value={brush.balance}
              set={(balance) => change({ balance, split: brush.split ?? secondary.current })}
            />
            <p class="hint">
              Choose a color to load the other edge. Change the first color from the main palette.
            </p>
          </>
        )
      case 'color':
        return (
          <>
            <ColorChooser color={brush.color} set={choose} />
            {brush.metallic && (
              <>
                <Range
                  label="Flake density"
                  defaultValue={defaultBrush.flakes!}
                  min={1}
                  value={brush.flakes}
                  set={(flakes) => change({ flakes })}
                />
                {oil && (
                  <Range
                    label="Paint polish"
                    defaultValue={defaultBrush.polish!}
                    value={brush.polish}
                    set={(polish) => change({ polish })}
                  />
                )}
                <p class="hint">{oil ? 'Finish applies to new paint. Lighting affects the whole canvas.' : 'Flakes follow the wash and settle into the grain.'}</p>
              </>
            )}
          </>
        )
      case 'layers':
        return <>
          <Layers studio={studio} act={act} update={update} drawing={drawing} />
          {studio.wetMap && <p class="hint wetness-scope" role="status">
            {wetnessScope}. {!hiddenGuide && !studio.live?.overlay && !studio.current.layer.tiles.size && 'This layer is empty. '}
            {wetnessHint}
          </p>}
        </>
      case 'paper':
        return (
          <>
            {Object.entries(papers).map(([paper, s]) => (
              <Item
                selected={paper === studio.paper}
                onClick={() => done({ kind: 'paper', paper: paper as Paper })}
              >
                <img class="paper-sample" src={paperIcon(paper as Paper)} alt="" />
                <span>
                  {s.name}
                  <small>{s.absorb > 1 ? 'Fast' : s.absorb < 1 ? 'Slow' : 'Medium'} absorption</small>
                </span>
              </Item>
            ))}
          </>
        )
      case 'tilt':
        return (
          <>
            <Dial
              label="Tilt direction"
              value={tilt}
              set={(v) => {
                studio.tilt = v
                adjustScene()
              }}
            />
            <Switch label="Drips" value={studio.water.drips} set={(drips) => water({ drips })} />
            {studio.water.drips && (
              <>
                <Range
                  label="Drip size"
                  defaultValue={defaultWater.dripSize}
                  value={studio.water.dripSize}
                  set={(dripSize) => water({ dripSize })}
                />
                <Range
                  label="Drip length"
                  defaultValue={defaultWater.dripLength}
                  value={studio.water.dripLength}
                  set={(dripLength) => water({ dripLength })}
                />
              </>
            )}
          </>
        )
      case 'time':
        return (
          <>
            <div class="speeds">
              {[0, 1, 2, 4, 8].map((n) => (
                <button
                  aria-label={n ? n + '×' : 'Pause'}
                  aria-pressed={n === effectiveSpeed}
                  onClick={() => {
                    if (n && wet) studio.dropFuture()
                    studio.speed = n
                    adjustScene()
                  }}
                >
                  {n ? n + '×' : <Icon i={CirclePause} size={18} />}
                </button>
              ))}
            </div>
            {wet && effectiveSpeed > 0 && rate && (
              <p class="hint">This wash is running at about {rate}×. The target is {effectiveSpeed}×.</p>
            )}
            {wet && !!studio.future.length && (
              <p class="hint">Undo paused the wash. Painting or resuming clears Redo.</p>
            )}
            {wetnessControls()}
            {studio.wetMap && !hiddenGuide && (
              <p class="hint">The guide follows the active layer. Select a lower layer to check a wash beneath this one.</p>
            )}
            <Range
              label="Diffusion"
              defaultValue={defaultWater.diffusion}
              value={studio.water.diffusion}
              set={(diffusion) => water({ diffusion })}
            />
            <Range
              label="Edge darkening"
              defaultValue={defaultWater.edge}
              value={studio.water.edge}
              set={(edge) => water({ edge })}
            />
            <Range
              label="Drying rate"
              defaultValue={defaultWater.drying}
              value={studio.water.drying}
              set={(drying) => water({ drying })}
            />
            <button
              class="secondary"
              disabled={Object.entries(defaultWater).every(
                ([key, value]) => studio.water[key as keyof Water] === value,
              )}
              onClick={() => water(defaultWater)}
            >
              Reset water &amp; drips
            </button>
            <button class="secondary" disabled={!wet} onClick={() => done({ kind: 'dry' })}>
              <Icon i={Sun} size={17} />
              Dry water on all layers
            </button>
          </>
        )
      case 'light':
        return (
          <>
            <Dial
              light
              label="Light direction"
              value={studio.light}
              set={lighting}
            />
            <Range
              label="Paint depth"
              defaultValue={defaultLight.depth!}
              value={studio.light.depth}
              set={(depth) => lighting({ depth })}
            />
            <Range
              label="Light height"
              defaultValue={Math.round(90 - 90 * Math.hypot(defaultLight.x, defaultLight.y))}
              min={0}
              max={90}
              unit="°"
              value={Math.round(90 - 90 * Math.hypot(studio.light.x, studio.light.y))}
              set={(altitude) => {
                const { x, y } = studio.light
                const angle = x || y ? Math.atan2(y, x) : -Math.PI * 0.75
                const radius = 1 - altitude / 90
                lighting({ x: Math.cos(angle) * radius, y: Math.sin(angle) * radius })
              }}
            />
            <Range
              label="Shadows"
              defaultValue={defaultLight.shadow}
              value={studio.light.shadow}
              set={(shadow) => lighting({ shadow })}
            />
            <Range
              label="Reflection"
              defaultValue={defaultLight.reflection}
              value={studio.light.reflection}
              set={(reflection) => lighting({ reflection })}
            />
            <Range
              label="Metal polish"
              defaultValue={defaultLight.polish!}
              value={studio.light.polish}
              set={(polish) => lighting({ polish })}
            />
            <Choice<Environment>
              label="Reflected scene"
              options={Object.entries(environments) as [Environment, string][]}
              value={studio.light.environment ?? 'studio'}
              set={(environment) => lighting({ environment })}
            />
            <button
              class="secondary"
              onClick={() => lighting(defaultLight)}
            >
              Reset lighting
            </button>
          </>
        )
      case 'export':
        return (
          <>
            {failedJPEG && <>
              <p role="alert">This device couldn’t make the JPEG at {failedJPEG.size} px. Export a PNG or choose a smaller size.</p>
              <button class="primary" onClick={() => exportPainting(failedJPEG.sharing, 'png')}>
                {failedJPEG.sharing ? 'Share as PNG instead' : 'Export PNG instead'}
              </button>
              <hr />
            </>}
            <Choice<Format>
              label="Image format"
              value={format}
              set={setFormat}
              options={[['png', 'PNG'], ['jpg', 'JPEG']]}
            />
            <Choice
              label="Export resolution"
              value={String(printScale)}
              set={setDensity}
              options={scales.map(n => [String(n), n + '×'])}
            />
            <p class="hint">{window.webkit?.messageHandlers?.save
              ? 'Choose where to save the image.'
              : 'Export downloads an image to this device.'}</p>
            <Item icon={FileImage} onClick={() => exportPainting()}>
              <span>
                Export {format === 'jpg' ? 'JPEG' : 'PNG'}
                <small>{width * printScale} × {height * printScale} px · 300 dpi</small>
              </span>
            </Item>
            {supportsSharing(format) && (
              <Item icon={Share} onClick={() => exportPainting(true)}>Share image…</Item>
            )}
          </>
        )
      case 'share':
        return prepared && (
          <div class="new-form">
            <p class="hint">{prepared.retry ? 'Your image is ready to share.' : 'Sharing is unavailable. You can still save the rendered image.'}</p>
            {prepared.retry && <button class="primary" onClick={() => share(prepared.file, true)}>
              <Icon i={Share} size={17} /> Share image
            </button>}
            <button class="secondary" onClick={() => {
              download(prepared.file, prepared.file.name).then(close, () => message('Couldn’t download this image.', true))
            }}>Download image</button>
          </div>
        )
      case 'reference':
        return (
          <>
            {reference && (
              <>
                <Choice
                  label="Reference position"
                  value={reference.overlay ? 'trace' : 'beside'}
                  options={[
                    ['beside', 'Beside'],
                    ['trace', 'Trace over'],
                  ]}
                  set={(v) => {
                    setReference({ ...reference, overlay: v === 'trace' })
                    setView(fit)
                  }}
                />
                {reference.overlay && (
                  <Range
                    label="Opacity"
                    defaultValue={defaultReferenceOpacity}
                    value={reference.opacity}
                    set={(opacity) => setReference({ ...reference, opacity })}
                  />
                )}
                <Switch
                  label="Grayscale reference"
                  value={reference.grayscale}
                  set={(grayscale) => setReference({ ...reference, grayscale })}
                />
              </>
            )}
            <button class="secondary" onClick={() => imageInput.current?.click()}>
              <Icon i={Image} size={17} />
              {reference ? 'Replace image' : 'Load reference image'}
            </button>
            {reference ? (
              <button class="secondary" onClick={removeReference}>
                Remove reference
              </button>
            ) : (
              <p class="hint">
                Keep an image beside your canvas or trace over it. References stay out of exports.
              </p>
            )}
          </>
        )
      case 'replay':
        return <Timelapse studio={studio} />
      case 'help':
        return (
          <div class="guide">
            <div>
              <h3>Getting started</h3>
              <p>
                Open the title menu to start a <b>New painting</b> or return to <b>My paintings</b> on this device.
                Try <b>Examples</b> to explore a moving wash or light up metallic oil.{' '}
                If two tabs edit the same painting, Drip keeps both copies. Use <b>Save project copy</b> for a backup.
              </p>
              <p>
                Drag a slider to adjust it. Tap its number or press Enter to type a value.
                Double-tap the filled bar or its track to reset it. In <b>Brush settings</b>, increase <b>Pulled string</b> to
                smooth strokes or set it to zero for direct control.
              </p>
              <p>
                Press on a Force Touch trackpad or roll your fingertip on the screen to widen a stroke.
                With a mouse, flick to taper. Open <b>Pressure</b> above Size to test your device,
                set firmness or enable second-finger and wheel control.
              </p>
              <p>
                Slide two fingers to pan and pinch to zoom. With a mouse, hold Space and drag to pan.
                To rest your hand on the screen, enable <b>Draw with pen only</b> in Brush settings.
              </p>

              <h3>Color &amp; mixing</h3>
              <p>
                Oil and watercolor share size and color. Both start with <b>Dirty brush</b> on.{' '}
                Tap the pigment strip beside <b>Rinse</b> to compare strokes with and without the paint left on the tip.
                <b> Rinse</b> clears that paint.
              </p>
              <p>
                Tap the color name to choose metal, flake density and oil polish. <b>Pick color → Paint</b>{' '}
                reloads a pigment and its finish. <b>Appearance</b> samples the lit color.
              </p>
              <p>
                On the same layer, water lifts dry pigment and beads on oil. Use <b>Lift</b> to blot soft highlights
                or <b>Smudge</b> to move the wash, wet oil or both. Set oil holds its shape.
              </p>
            </div>
            <div>
              <h3>Watercolor</h3>
              <p>
                New canvases tilt down 10°. Paint over a wet stroke to feed a drip. Use <b>Tilt</b> to steer it.
                Press <kbd>V</kbd> or turn on <b>Show wetness</b> in Wet, Lift or Drying time.
                Only the active layer is marked. Rising stripes show water, dots show damp paper
                and falling stripes show set oil.
                Tap a drying wash with <b>Wet</b> for a backrun.
              </p>
              <p>
                Speed also controls diffusion, edge darkening and drying. The clock shows the measured speed
                when a large wash falls behind. A paused painting stays paused when reopened.
              </p>
              <p>
                Use the <b>Rigger</b> for fine lines and tapered branches. Press <b>M</b> to mask paper or paint.
                Bracket keys resize either tool by 1 px. Green areas resist water and pigment on this layer.
                <b> Peel mask</b> clears the whole mask. Peel while wet for soft edges.
              </p>

              <h3>Oil</h3>
              <p>
                In <b>Oil → Palette knife</b>, choose a blade and consistency above Size. Adjust Roll and Tip lift
                below Load. Tap <b>Split</b> for two colors, then press and pull to form a petal.
                Recent pairs appear above the palette.
              </p>
              <p>
                <b>Stipple</b> leaves peaks, <b>Paint tube</b> lays a cord and <b>Splatter</b> flicks drops.
              </p>
              <p>
                With a bristle brush, lower <b>Load</b> to 0% for <b>Pickup only</b>. Dip into wet colors, lift and
                brush elsewhere. Rinse to empty the hairs or reload to paint from the palette.
              </p>
              <p>
                Press 1–5 for blades or Shift + 1–5 for consistency. With <b>Smudge</b>, press 1–4 for
                Bristles, Smooth, Ripple or Scrape. <b>Dry</b> sets oil where you brush.
                <b> Set oil</b> fixes this layer. Undo to work it again.
              </p>
            </div>
            <div class="guide-keys">
              <h3>Keyboard shortcuts</h3>
              <div class="shortcuts">
                {tools.map(([, label, , key]) => (
                  <span>
                    {label}
                    <kbd>{key}</kbd>
                  </span>
                ))}
                <span>Rinse brush <kbd>R</kbd></span>
                <span>Brush size <kbd>[ ]</kbd></span>
                <span>Fit <kbd>0</kbd></span>
                <span>Pick <kbd>Alt</kbd></span>
                <span>Wetness <kbd>V</kbd></span>
              </div>
            </div>
          </div>
        )
    }
  }
  return (
    <div class={'app' + (reference && !reference.overlay ? ' with-ref' : '')}>
      {header}
      <main onPointerDownCapture={greet}>
        <Surface
          studio={studio}
          view={view}
          setView={setView}
          setFitScale={setScale}
          tool={space ? 'pan' : tool}
          brush={activeBrush}
          eraser={eraser}
          change={lifted}
          warn={message}
          drawing={drawing}
          refImage={reference}
          pressure={pressure}
          fingerRange={fingerRange}
          penOnly={penOnly}
          busy={!!busy}
          previewing={open?.id === 'replay'}
          pick={pick}
        />
        {reference && !reference.overlay && (
          <div class="beside card">
            <div>
              <span>Reference</span>
              <Btn label="Remove reference" size={16} icon={X} onClick={removeReference} />
            </div>
            <img alt="Reference" src={reference.src} style={{ filter: reference.grayscale ? 'grayscale(1)' : undefined }} />
          </div>
        )}
        <nav class="tools card" aria-label="Tools">
          <div class="card paint-tools">{paintTools.map(toolButton)}</div>
          <div class="card other-tools">
            {otherTools.map(toolButton)}
            <Btn label="Rinse brush" className="rinse" shortcut="R"
              hint={rinseHint}
              disabled={!brush.dirty && !pickupOnly(brush)} onClick={() => rinse(true)}>
              {pigmentTip?.strip ?? <Icon i={GlassWater} size={18} />}
              Rinse
            </Btn>
          </div>
        </nav>
        {compact && (
          <div class="inspector-dismiss" onClick={closeInspector}>
            <button aria-label="Close paint controls"><Icon i={X} size={20} /></button>
          </div>
        )}
        {inspector}
        {dock}
        {!painted.current && !greeted.current && !studio.log.length && !open && !compact && !notice.text && (
          <div class="welcome" ref={welcome}>
            {studio.spec.sample && !currentCard(studio) ? (
              <div class="start-options">
                <b>Drag to paint here</b>
                <button class="link" onClick={() => switchPainting(blankPaper())}>Start with blank paper</button>
                <button class="link" onClick={() => menu('examples')}>Examples</button>
              </div>
            ) : (
              <>
                <b>Drag across the paper to paint.</b>
                Paint over a wet stroke to feed a drip. Use Tilt to steer it.
              </>
            )}
          </div>
        )}
        {example && tried.current !== example && !studio.history.length && !studio.future.length && !busy && !open && !compact && !notice.text && (
          <div class="welcome" ref={tip}>
            <b>{example.name}</b> {example.hint}
          </div>
        )}
        <div hidden class="cursor size-ring" ref={ring} />
        <Btn label="Studio guide" icon={CircleHelp} size={20} className="help" onClick={show('help')} />
        <div class="mobile-actions">
          {masked && (
            <Btn label="Peel mask" className="card quick-peel" onClick={() => act({ kind: 'peel' })}>
              Peel<span> mask</span>
            </Btn>
          )}
          <Btn
            label="Paint controls"
            className="card inspector-trigger"
            expanded={compact}
            icon={SlidersHorizontal}
            onClick={() => compact ? closeInspector() : setCompact(true)}
          >
            <span>Brush</span>
            <ColorDab color={brush.color} drawing={drawing} />
          </Btn>
        </div>
        {!drawerComparison && popup}
        <div class="announce" role="status">{notice.text}</div>
        {offerPen && !notice.text && !off && !unsaved && !busy && !open && !compact && (
          <div class="notice pen-offer" role="group" aria-label="Pen detected">
            <div aria-live="polite"><b>Draw with pen only?</b><br />Use fingers for pan and zoom.</div>
            <button onClick={() => choosePen(false)}>Keep both</button>
            <button onClick={() => choosePen(true)}>Pen only</button>
          </div>
        )}
        {notice.text && (
          <div class={'notice' + (notice.sticky ? ' sticky' : '') + (notice.quick ? ' quick' : '')}>
            {notice.text}
            {notice.sticky && <Btn label="Dismiss" icon={X} size={16} onClick={() => message('')} />}
          </div>
        )}
        {(off || unsaved) && (
          <div role="status" class="notice autosave-off">
            <span>{offText[off] ?? 'Couldn’t autosave. Save a project copy before closing.'}</span>
            {off === 'storage' && <button disabled={retrying} onClick={retryStorage}>{retrying ? 'Trying…' : 'Retry'}</button>}
            <button onClick={() => saveProject()}>Save a copy</button>
          </div>
        )}
        {busy && (
          <div role="status" class={rebuilding ? 'loading rebuilding' : 'loading'}>
            {opener.current ? (
              <section class="card recovery">
                <p>{busy}</p>
                <button class="secondary" onClick={cancelOpen}>
                  Cancel
                </button>
              </section>
            ) : (
              busy
            )}
          </div>
        )}
        <input
          hidden
          type="file"
          accept="image/*"
          ref={imageInput}
          onChange={(e) => {
            const f = e.currentTarget.files?.[0]
            if (f) addReference(f)
            e.currentTarget.value = ''
          }}
        />
        <input
          hidden
          type="file"
          accept={projectAccept(navigator)}
          ref={projectInput}
          onChange={(e) => {
            const f = e.currentTarget.files?.[0]
            if (f) confirmOpen(f)
            e.currentTarget.value = ''
          }}
        />
      </main>
    </div>
  )
}

function launch() {
  warm()
  const root = document.getElementById('app')!
  // An error from a handler or a promise nobody awaited. Events with no
  // error object, such as a ResizeObserver loop, are harmless.
  const page = new URL(document.baseURI)
  addEventListener('error', (e) => {
    if (e.error && !externalScriptError(page, e.error, e.filename)) fault(e.error)
  })
  addEventListener('unhandledrejection', (e) => {
    if (!externalScriptError(page, e.reason)) fault(e.reason)
  })
  let saved: Painting | undefined
  let off: Off = ''
  const controller = new AbortController()
  let visible = false,
    percent = -1
  const show = () => {
    if (!visible || controller.signal.aborted) return
    render(
      <div class="loading">
        <section class="card recovery">
          <img width="34" height="34" src="./mark.png?v=4" alt="" />
          <h2 role="status">{saved ? 'Restoring your painting' : 'Preparing the studio'}</h2>
          <progress aria-label="Restore progress" max={100} value={percent >= 0 ? percent : undefined} />
          {saved && (
            <p>
              {percent < 0 ? 'Checking the saved canvas…' : `Replaying strokes and water flow · ${percent}%`}
            </p>
          )}
          <button class="secondary" onClick={() => blank(false)}>
            Open a blank canvas
          </button>
          {saved && <small>Find this painting under My paintings.</small>}
        </section>
      </div>,
      root,
    )
  }
  const timer = setTimeout(() => {
    visible = true
    show()
  }, 300)
  function enter(studio: Studio, warning = '') {
    clearTimeout(timer)
    // Don't pin the first painting and its tile buffers in the root props
    // for the rest of the session after switching to a different painting.
    shown = studio
    render(
      <Boundary>
        <App warning={warning} autosave={off} />
      </Boundary>,
      root,
    )
  }
  function blank(failed: boolean) {
    if (controller.signal.aborted) return
    controller.abort()
    enter(new Studio(blankPaper()),
      failed ? 'Couldn’t open this painting. You can still download it from My paintings.' : '')
  }
  const options = {
    accelerate,
    signal: controller.signal,
    progress: (fraction: number) => {
      const value = Math.min(99, Math.floor(fraction * 100))
      if (value !== percent) {
        percent = value
        show()
      }
    },
  }
  loadPainting()
    .catch(() => {
      off = 'storage'
      return undefined
    })
    .then(found => {
      controller.signal.throwIfAborted()
      // Finder is waiting to open a file. Skip replay of the last painting.
      if (window.dripImporting) return new Studio(blankPaper())
      saved = found
      show()
      return openLocal(saved, options)
    })
    .then(initial => {
      if (!controller.signal.aborted) enter(initial)
    })
    .catch(error => {
      if (controller.signal.aborted) return
      console.error(error)
      blank(!!saved)
    })
}
if (window.dripCheckResume) window.dripResumeTest = checkResume()
else launch()
