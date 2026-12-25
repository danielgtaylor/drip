import type { Film, Live } from './gpu/index.js'
import { Layer, Tile, BOUND, SIDE, STRIDE, M, METAL, OIL, R, offset, transport, type Run } from './paint.ts'
import { setOil } from './oil.ts'
import { Stroke } from './brush.ts'
import { validResidue } from './bristles.ts'
import { pickupOnly, validOilLoad, type OilLoad } from './pickup.ts'
import {
  blades,
  brushes,
  defaultLight,
  defaultTiltDegrees,
  defaultWater,
  environments,
  hexColor,
  papers,
  paperPixels,
  smears,
  SIDE as PAPER_SIDE,
} from './materials.ts'
import type { Brush, Light, PaintTool, Paper, Point, Residue, Vec, Water } from './materials.ts'
import { invalidate, paintChanges } from './render.ts'
import { bounded, type RestoreOptions, type HistoryTail, type SavedStates } from './recovery.ts'

export const starter: Spec = { name: 'Alpine Lake', width: 1800, height: 1200, paper: 'cold', sample: true }
export type Spec = { name: string; width: number; height: number; paper: Paper; sample: boolean }
export type Sheet = {
  id: number
  name: string
  visible: boolean
  opacity: number
  layer: Layer
  canvas: HTMLCanvasElement
}
export type Command =
  | { kind: 'stroke'; brush: Brush; tool: PaintTool; seed: number; residue?: Residue; oilLoad?: OilLoad }
  | { kind: 'setOil' | 'dry' | 'peel' | 'add' | 'clear' | 'delete' | 'raise' | 'lower' }
  | { kind: 'paper'; paper: Paper }
  | { kind: 'change'; target?: number; changes: Partial<Pick<Sheet, 'visible' | 'name' | 'opacity'>> }
type Contact = [x: number, y: number, pressure: number, ms: number]
type Sample = Contact | [...Contact, tiltX: number, tiltY: number]
const unpack = (s: Sample): Point => ({ x: s[0], y: s[1], pressure: s[2], tiltX: s[4], tiltY: s[5] })
// Old recordings carry gravity only. Keep this short form for the
// defaults. A negative drip length means the outlets are closed.
type Clock = [steps: number, gravityX: number, gravityY: number]
export type Flow =
  Clock | [...Clock, diffusion: number, edge: number, drying: number, size: number, length: number]
function flowSample(x: number, y: number, water: Water): Flow {
  const { diffusion, edge, drying, drips, dripSize, dripLength } = water
  if (diffusion === 50 && edge === 50 && drying === 50 && drips && dripSize === 50 && dripLength === 50)
    return [1, x, y]
  return [1, x, y, diffusion, edge, drying, dripSize, drips ? dripLength : -1]
}
export function flowWater(event: Flow): Water {
  if (event.length === 3) return defaultWater
  return {
    diffusion: event[3],
    edge: event[4],
    drying: event[5],
    dripSize: event[6],
    dripLength: Math.max(0, event[7]),
    drips: event[7] >= 0,
  }
}
// Older gpu entries can be CPU brush marks followed by GPU flow. Only
// opt into the newer contact shaders when the entry records that choice.
export type Entry = {
  gpu?: boolean
  gpuBrush?: boolean
  rinsedBefore?: true
  command: Command
  layer: number
  events: (Sample | Flow)[]
}
export type Project = {
  version: 1
  oilLoad?: OilLoad
  // Present only while the brush is rinsed after the last paint stroke,
  // which replay would otherwise load it from again.
  rinsed?: true
  spec: Spec
  log: Entry[]
  // Built-in examples keep their original marks below the undo boundary.
  undoStart?: number
  light: Light
  speed?: number
  water?: Water
  tilt: Vec
  selection: number
}
type Backup = Map<Layer, Map<number, Tile | undefined>>
type Checkpoint = {
  film?: Film
  replay?: boolean
  fromLog?: boolean
  entry: Entry
  sheets: Sheet[]
  active: Map<Layer, Set<number>>
  selection: number
  runs: Map<Layer, Run[]>
  phase: Map<Layer, number>
  paper: Paper
  residue?: Residue
  oilLoad?: OilLoad
  rinsed: boolean
  changes: Backup
  bytes: number
}

export function canvas(w: number, h: number) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}
function paperSwatch(id: Paper) {
  const c = canvas(PAPER_SIDE, PAPER_SIDE)
  c.getContext('2d')!.putImageData(new ImageData(paperPixels(id), PAPER_SIDE, PAPER_SIDE), 0, 0)
  return c
}

let alpine: HTMLImageElement
export async function loadSample(patience = 8000) {
  if (alpine?.naturalWidth) return
  const img = new Image()
  img.src = window.dripSample ?? new URL('alpine.png', document.baseURI).href
  // Drawing needs the decoded picture. A background tab can put decoding
  // off until it is shown, so only give up while the page is in view.
  const decoded = img.decode()
  for (;;) {
    try {
      await bounded(decoded, patience)
      break
    } catch (error) {
      if (!document.hidden) throw error
      await new Promise((shown) => document.addEventListener('visibilitychange', shown, { once: true }))
    }
  }
  alpine = img
}

const HISTORY_BYTES = 88 * 1024 * 1024
export const HISTORY_LIMIT = 48
export class Studio {
  spec: Spec
  paper: Paper
  base: HTMLCanvasElement
  sheets: Sheet[] = []
  selection = 1
  light = { ...defaultLight }
  speed = 1
  water = { ...defaultWater }
  private provisional?: Checkpoint
  wetMap?: HTMLCanvasElement
  private mapped?: Layer
  private unmapped?: Set<number>
  tilt = { x: 0, y: defaultTiltDegrees / 90 }
  // Like the light dial, tilt is an angle in quarter turns. The component
  // of gravity along the sheet is sin(angle). Store the force in clock
  // events so replay never reinterprets a previously recorded water step.
  get downhill() {
    const { x, y } = this.tilt
    const radius = Math.hypot(x, y)
    const scale = radius ? Math.sin(Math.min(1, radius) * Math.PI / 2) / radius : 0
    return { x: x * scale, y: y * scale }
  }
  log: Entry[] = []
  private undoStart = 0
  history: Checkpoint[] = []
  future: Checkpoint[] = []
  live?: Live
  states?: SavedStates
  requestDetail?: () => void
  get input(): Live | Studio {
    return this.live ?? this
  }
  get activeStroke() {
    return this.stroke
  }
  private stroke?: Stroke
  private preview?: { stroke: Stroke; start: number }
  private started = 0
  residue?: Residue
  oilLoad?: OilLoad
  rinsed = false

  constructor(spec: Spec) {
    this.spec = { ...spec }
    this.paper = spec.paper
    const { width: w, height: h } = spec
    this.base = canvas(w, h)
    this.setPaper(spec.paper)
    const first = this.newSheet(1)
    if (spec.sample) {
      const ctx = first.canvas.getContext('2d')!
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(alpine, w * 0.04, h * 0.04, w * 0.92, h * 0.92)
      first.layer.importWash(ctx.getImageData(0, 0, w, h).data)
      ctx.clearRect(0, 0, w, h)
    }
    this.sheets.push(first)
  }

  get current() {
    return this.sheets.find((s) => s.id === this.selection)!
  }
  get wet() {
    return this.sheets.some((s) => this.live?.isWet(s.layer) ?? s.layer.active.size > 0)
  }
  // A stained brush may reload its own medium. A change of medium
  // must not turn the oil underneath a wash into mobile pigment.
  carryColor(brush: Brush) {
    if (!brush.dirty || !this.residue) return
    for (let i = this.log.length - 1; i >= 0; i--) {
      const cmd = this.log[i].command
      if (cmd.kind === 'stroke' && cmd.tool === 'paint')
        return cmd.brush.medium === brush.medium ? this.residue : undefined
    }
  }

  rinse() {
    this.residue = undefined
    this.oilLoad = undefined
    this.rinsed = true
  }

  get count() {
    return this.log.reduce((n, e) => n + Number(e.command.kind === 'stroke'), 0)
  }
  get project(): Project {
    // A paint stroke already in the saved log reloads the brush on replay.
    const rinsed = this.rinsed && !(this.stroke?.tool === 'paint' && !this.provisional)
    return {
      version: 1,
      oilLoad: this.oilLoad,
      ...(rinsed ? { rinsed: true as const } : undefined),
      spec: this.spec,
      log: this.provisional ? this.log.slice(0, -1) : this.log,
      ...(this.undoStart && { undoStart: this.undoStart }),
      // Undo pauses a wet painting. Redo is local to the session, so
      // save the effective clock even when Redo caused the pause.
      speed: this.future.length && this.wet ? 0 : this.speed,
      light: this.light,
      water: this.water,
      tilt: this.tilt,
      selection: this.selection,
    }
  }

  newSheet(id: number): Sheet {
    const { width, height } = this.spec
    const surface = canvas(width, height)
    // These surfaces are updated from CPU tiles and sampled by the picker.
    surface.getContext('2d', { willReadFrequently: true })
    return {
      id,
      name: 'Layer ' + id,
      visible: true,
      opacity: 100,
      layer: new Layer(width, height),
      canvas: surface,
    }
  }

  private setPaper(id: Paper) {
    this.paper = id
    const ctx = this.base.getContext('2d')!
    ctx.fillStyle = ctx.createPattern(paperSwatch(id), 'repeat')!
    ctx.fillRect(0, 0, this.base.width, this.base.height)
    this.sheets.forEach((s) => invalidate(s.layer))
  }

  setLight(light: Light) {
    this.light = light
    this.sheets.forEach((s) => invalidate(s.layer, true))
  }
  showWater(value: boolean) {
    this.wetMap = value ? canvas(this.spec.width, this.spec.height) : undefined
    this.mapped = undefined
    this.unmapped = undefined
  }
  get wetnessHidden() {
    const { visible, opacity } = this.current
    return !visible ? 'Hidden' : !opacity ? '0% opacity' : undefined
  }
  // Called before attaching the guide and before painting tiles. Clear the
  // previous layer immediately, even when the next animation frame is busy.
  wetnessSurface() {
    const surface = this.wetMap && !this.wetnessHidden ? this.live?.overlay ?? this.wetMap : undefined
    if (!surface || surface !== this.wetMap) {
      this.mapped = undefined
      this.unmapped = undefined
      return surface
    }
    if (this.mapped !== this.current.layer) {
      this.mapped = this.current.layer
      this.wetMap.getContext('2d')!.clearRect(0, 0, this.spec.width, this.spec.height)
      // Refresh only the guide. Re-shading an unchanged GPU result on
      // the CPU can round pigment differently and change a later export.
      this.unmapped = new Set(this.mapped.active)
      for (const [k, t] of this.mapped.tiles) if (t.body) this.unmapped.add(k)
    }
    return this.wetMap
  }
  get dirty() {
    return (
      this.guideLayer !== this.current.layer ||
      !!this.live?.dirty ||
      !!this.preview?.stroke.layer.changed.size ||
      this.sheets.some((s) => s.layer.changed.size) ||
      (!!this.wetMap && !this.wetnessHidden && !this.live?.overlay &&
        (this.mapped !== this.current.layer || !!this.unmapped?.size))
    )
  }
  // A translucent guide for the active sheet only. Never bake it into
  // paint, eyedropper samples, layer thumbnails or a still export.
  readonly resist = canvas(1, 1)
  private guideLayer?: Layer
  private seals = new Map<number, {tile: Tile; revision: number}>()
  private showResist(layer: Layer) {
    this.guideLayer = this.current.layer
    if (!layer.masked && !this.seals.size) return
    if (this.resist.width !== layer.width || this.resist.height !== layer.height) {
      this.resist.width = layer.width
      this.resist.height = layer.height
    }
    const ctx = this.resist.getContext('2d')!
    for (const [k, {tile}] of this.seals) {
      if (layer.tiles.get(k)?.masked) continue
      ctx.clearRect(tile.x, tile.y, SIDE, SIDE)
      this.seals.delete(k)
    }
    if (!this.seals.size && !layer.masked) {
      this.resist.width = this.resist.height = 1
      return
    }
    let patch: ImageData | undefined
    for (const [k, tile] of layer.tiles) {
      if (!tile.masked) continue
      const old = this.seals.get(k)
      if (old?.tile === tile && old.revision === tile.revision) continue
      patch ??= ctx.createImageData(SIDE, SIDE)
      const a = patch.data
      for (let i = 0, j = 0; i < a.length; i += 4, j += STRIDE) {
        a[i] = 12
        a[i+1] = 170
        a[i+2] = 157
        a[i+3] = tile.data[j + BOUND] < 0 ? 118 : 0
      }
      ctx.putImageData(patch, tile.x, tile.y)
      this.seals.set(k, {tile, revision: tile.revision})
    }
  }

  private firstSheet = 0
  render(deadline = Infinity) {
    if (this.requestDetail && this.dirty) this.requestDetail()
    this.live?.render()
    this.showResist(this.preview?.stroke.layer ?? this.current.layer)
    // This overlay is never part of the layer, eyedropper, PNG or replay.
    const guide = this.wetnessSurface()
    const map = this.mapped ? guide?.getContext('2d') ?? undefined : undefined
    // Share bounded render time across sheets, even when the bottom layer
    // is large enough to keep the entire frame busy on every tick.
    for (let n = 0; n < this.sheets.length; n++) {
      const s = this.sheets[(this.firstSheet + n) % this.sheets.length]
      if (this.live?.display(s)) continue
      paintChanges(
        s.layer,
        s.canvas.getContext('2d')!,
        this.paper,
        this.light,
        deadline,
        s.layer === this.mapped ? map : undefined,
        s.layer === this.mapped ? this.unmapped : undefined,
      )
    }
    if (deadline !== Infinity) this.firstSheet = (this.firstSheet + 1) % this.sheets.length
    if (this.preview)
      paintChanges(
        this.preview.stroke.layer,
        this.current.canvas.getContext('2d')!,
        this.paper,
        this.light,
        deadline,
        map,
      )
  }
  composite(target?: HTMLCanvasElement, replay?: { layer: Layer; surface: HTMLCanvasElement }, guides = false) {
    this.render()
    const c = target ?? canvas(this.spec.width, this.spec.height)
    const ctx = c.getContext('2d')!
    ctx.drawImage(this.base, 0, 0, c.width, c.height)
    for (const s of this.sheets)
      if (s.visible) {
        ctx.globalAlpha = s.opacity / 100
        const source = replay?.layer === s.layer ? replay.surface : this.live?.display(s, true) ?? s.canvas
        ctx.drawImage(source, 0, 0, c.width, c.height)
      }
    ctx.globalAlpha = 1
    if (guides && this.current.visible && this.current.opacity && this.seals.size) ctx.drawImage(this.resist, 0, 0, c.width, c.height)
    return c
  }
  // Pick the actual pigment on the uppermost visible sheet. The water
  // film and the oil body store optical density on different scales.
  material(p: Point, sample?: { layer: Layer; data: Float32Array }) {
    const x = Math.floor(p.x), y = Math.floor(p.y), i = offset(x, y)
    for (let n = this.sheets.length - 1; n >= 0; n--) {
      const sheet = this.sheets[n]
      if (!sheet.visible || !sheet.opacity) continue
      const tile = sheet.layer.at(x, y)
      const live = sample?.layer === sheet.layer
      const data = live ? sample.data : tile?.data
      if (!data) continue
      const at = live ? 0 : i
      const mass = data[at + M]
      const wash = mass > 0.008
      if (!wash && (!tile?.oil || data[at + OIL] < 0.005)) continue
      const pigment = wash ? data : tile!.oil!
      const j = wash ? at + R : i >> 1
      const density = wash ? mass : 1
      const channel = (k: number) => 255 * Math.exp(-Math.max(0, pigment[j + k] / density))
      const metal = wash ? data[at + METAL] / mass : pigment[j + 3]
      const flakes = Math.min(100, Math.round(metal * 100))
      return {
        color: hexColor(channel(0), channel(1), channel(2)),
        metallic: flakes > 0,
        flakes: flakes || 100,
        polish: 100 - ((tile?.body?.[i >> 3] ?? 0) >> 8),
        medium: wash ? 'watercolor' as const : 'oil' as const,
      }
    }
  }

  sample(p: Point) {
    this.render()
    const ctx = canvas(1, 1).getContext('2d')!
    const plot = (c: HTMLCanvasElement) =>
      ctx.drawImage(c, Math.floor(p.x), Math.floor(p.y), 1, 1, 0, 0, 1, 1)
    plot(this.base)
    for (const s of this.sheets)
      if (s.visible) {
        ctx.globalAlpha = s.opacity / 100
        plot(this.live?.display(s, true) ?? s.canvas)
      }
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    return hexColor(r, g, b)
  }

  // On reopen, only keep pointers into the existing recording. No pigment,
  // layer lists or runoff paths are copied until the artist asks for Undo.
  restoreHistory(start = 0) {
    this.undoStart = start
    const kept = new Map(this.history.map(cp => [cp.entry, cp]))
    const first = Math.max(start, this.log.length - HISTORY_LIMIT)
    this.history = this.log.slice(first).map(entry => kept.get(entry) ?? {
      entry, selection: entry.layer, replay: true, fromLog: true, rinsed: !!entry.rinsedBefore,
      sheets: [], changes: new Map(), phase: new Map(), runs: new Map(), active: new Map(),
      paper: this.paper, bytes: 0,
    })
  }
  // A replay for Undo can also reconstruct the preceding edits. Collect
  // their first writes exactly like live strokes, within the same budget.
  remember(entry: Entry) {
    const cp = this.checkpoint(entry)
    cp.fromLog = true
    cp.selection = entry.layer
    cp.rinsed = !!entry.rinsedBefore
    if (cp.rinsed) cp.residue = cp.oilLoad = undefined
    this.history.push(cp)
    this.trim()
    this.watch(cp)
  }
  private checkpoint(entry: Entry): Checkpoint {
    return {
      entry,
      selection: this.selection,
      sheets: this.sheets.map((s) => ({ ...s })),
      paper: this.paper,
      residue: this.residue,
      oilLoad: this.oilLoad,
      rinsed: this.rinsed,
      changes: new Map(),
      bytes: 0,
      phase: new Map(this.sheets.map((s) => [s.layer, s.layer.phase])),
      runs: new Map(this.sheets.map((s) => [s.layer, s.layer.runs.map((p) => ({ ...p }))])),
      active: new Map(this.sheets.map((s) => [s.layer, new Set(s.layer.active)])),
    }
  }
  // Only copy a tile on its first write after an edit. Fluid updates that
  // follow an edit belong to it too, so undo restores the water as well.
  private watch(cp?: Checkpoint) {
    if (cp?.replay) cp = undefined
    for (const { layer } of this.sheets) {
      const changes = cp?.changes.get(layer) ?? new Map<number, Tile | undefined>()
      cp?.changes.set(layer, changes)
      layer.before = cp
        ? (key, tile) => {
            if (cp.film?.layer === layer || changes.has(key)) return
            changes.set(key, tile?.clone())
            const size = tile?.bytes ?? 0
            cp.bytes += size
            if (!this.provisional) this.trim()
          }
        : undefined
    }
  }

  dropFuture() {
    for (const cp of this.future) cp.film?.dispose()
    this.future = []
  }
  // A lost device invalidates film snapshots. Oil checkpoints still
  // hold their editable CPU tiles and can be undone immediately.
  releaseFilms() {
    for (const cp of [...this.history, ...this.future]) if (cp.film) this.release(cp)
    this.watch(this.history.at(-1))
  }
  // A wash can have newer pigments on the device than in its CPU tiles.
  // Rebuild the completed work, keeping the undo/redo entries. A finger
  // still on the glass needs a real checkpoint in case it becomes a pinch.
  async recoverWash(progress?: RestoreOptions['progress'], accelerate?: RestoreOptions['accelerate']) {
    const active = this.stroke && this.log.at(-1)
    const log = active ? this.log.slice(0, -1) : this.log
    const recovered = await restore({ ...this.project, log }, { progress, accelerate, states: this.states })
    for (const cp of [...this.history, ...this.future]) if (!cp.replay) this.release(cp)
    this.sheets = recovered.sheets
    this.mapped = undefined
    this.pending = this.preview = undefined
    if (active) {
      this.history.pop()
      const cp = this.checkpoint(active)
      this.history.push(cp)
      if (this.provisional) this.provisional = cp
      this.watch(cp)
      this.apply(active)
      for (const event of active.events) this.consume(event)
    }
  }
  // Retain the edit even when its material snapshot no longer fits.
  private release(cp: Checkpoint) {
    cp.film?.dispose()
    cp.film = undefined
    cp.sheets = []
    cp.changes.clear()
    cp.phase.clear()
    cp.active.clear()
    cp.runs.clear()
    cp.bytes = 0
    cp.replay = true
  }
  replaceFilm(cp: Checkpoint, film: Film) {
    cp.bytes += film.bytes - (cp.film?.bytes ?? 0)
    cp.film?.dispose()
    cp.film = film
    if (!this.provisional) this.trim()
  }
  private trim() {
    while (this.history.length > HISTORY_LIMIT) this.history.shift()!.film?.dispose()
    let bytes = 0
    // Count both directions, starting with the nearest edits. Keep at
    // least the current checkpoint while its fluid is still changing.
    for (let i = 1; i <= Math.max(this.history.length, this.future.length); i++) {
      for (const stack of [this.history, this.future]) {
        const cp = stack.at(-i)
        if (!cp || cp.replay) continue
        bytes += cp.bytes
        if (bytes > HISTORY_BYTES && !(i === 1 && stack === this.history)) this.release(cp)
      }
    }
  }

  rebuildEdit(redo: boolean, options?: RestoreOptions) {
    const cp = (redo ? this.future : this.history).at(-1)!
    const log = redo ? [...this.log, cp.entry] : this.log.slice(0, -1)
    // Do not apply the current tip's load or a later rinse to an earlier stroke.
    const project = { ...this.project, selection: cp.selection, log, oilLoad: cp.oilLoad, rinsed: cp.rinsed || undefined }
    // Bound the extra work on the first Undo, especially for GPU readbacks.
    const keepUndo = redo ? 0 : Math.min(5, this.history.length - 1)
    return restore(project, { ...options, keepUndo, states: this.states })
  }
  finishReplay(redo: boolean, restored: Studio) {
    this.resolveFlow()
    const cp = (redo ? this.future : this.history).pop()!
    const to = redo ? this.history : this.future
    to.push(this.checkpoint(cp.entry))
    // Deltas refer to specific Layer objects. Rebuild the opposite
    // direction from its log too once those objects have been replaced.
    for (const c of [...this.history, ...this.future]) if (!c.replay) this.release(c)
    // Only the replay's checkpoints refer to the new layers. Keep any
    // original brush state from live edits evicted under memory pressure.
    for (let i = 1; i <= this.history.length; i++) {
      const previous = this.history.at(-i)!
      const kept = restored.history.at(-i)
      if (!kept || kept.replay || kept.entry !== previous.entry) break
      if (previous.fromLog) this.history[this.history.length - i] = kept
      else {
        const { sheets, changes, phase, runs, active, paper, bytes } = kept
        Object.assign(previous, { sheets, changes, phase, runs, active, paper, bytes, replay: false })
      }
    }
    this.log = restored.log
    this.sheets = restored.sheets
    this.selection = cp.selection
    this.residue = cp.fromLog ? restored.residue : cp.residue
    this.oilLoad = cp.fromLog ? restored.oilLoad : cp.oilLoad
    this.rinsed = cp.rinsed
    this.mapped = undefined
    if (this.paper !== restored.paper) this.setPaper(restored.paper)
    this.watch(this.history.at(-1))
  }
  // Every layer is replaced when this ends. A returning GPU waits for it.
  replaying = false
  private async replayEdit(redo: boolean, options?: RestoreOptions) {
    this.replaying = true
    try {
      const restored = await this.rebuildEdit(redo, options)
      options?.signal?.throwIfAborted()
      this.finishReplay(redo, restored)
    } finally {
      this.replaying = false
    }
  }

  private swap(cp: Checkpoint, film?: Film) {
    this.resolveFlow()
    const back = this.checkpoint(cp.entry)
    back.film = film
    back.bytes += film?.bytes ?? 0
    if (cp.film !== film) cp.film?.dispose()
    for (const { layer } of this.sheets) layer.before = undefined
    for (const [layer, changes] of cp.changes) {
      const inverse = new Map<number, Tile | undefined>()
      back.changes.set(layer, inverse)
      for (const [key, tile] of changes) {
        const after = layer.tiles.get(key)
        inverse.set(key, after)
        back.bytes += after?.bytes ?? 0
        if (tile?.oil || after?.oil) layer.markShadows(key)
        if (tile) layer.tiles.set(key, tile)
        else layer.tiles.delete(key)
        layer.invalidate(key)
      }
    }
    this.sheets = cp.sheets
    this.selection = cp.selection
    this.residue = cp.residue
    this.oilLoad = cp.oilLoad
    this.rinsed = cp.rinsed
    for (const [layer, active] of cp.active) layer.active = active
    for (const [layer, phase] of cp.phase) layer.phase = phase
    for (const [layer, runs] of cp.runs) layer.runs = runs
    if (this.paper !== cp.paper) this.setPaper(cp.paper)
    return back
  }
  undo(film?: Film, options?: RestoreOptions) {
    // Undo before the pen lifts takes back the whole mark drawn so far.
    if (this.stroke) this.finish()
    if (this.history.at(-1)?.replay) return this.replayEdit(false, options)
    const cp = this.history.pop()
    if (!cp) return
    this.future.push(this.swap(cp, film))
    this.log.pop()
    this.watch(this.history.at(-1))
    this.trim()
  }
  redo(film?: Film, options?: RestoreOptions) {
    // Lifting the pen ends the redo branch, like any other new edit.
    if (this.stroke) this.finish()
    if (this.future.at(-1)?.replay) return this.replayEdit(true, options)
    const cp = this.future.pop()
    if (!cp) return
    const inverse = this.swap(cp, film)
    this.history.push(inverse)
    this.log.push(cp.entry)
    this.watch(inverse)
    this.trim()
  }

  // A second finger converts an in-progress touch into navigation.
  // The first finger must not evict history or invalidate Redo.
  cancelTouch() {
    const cp = this.provisional
    if (!cp) return
    this.resolveFlow()
    this.stroke = this.provisional = undefined
    this.history.pop()
    this.log.pop()
    this.swap(cp)
    this.watch(this.history.at(-1))
  }

  // A lost oil device can leave some tiles committed and others pending.
  // Rewind this one edit and continue its samples with the CPU brush.
  restartOil() {
    const cp = this.history.at(-1)
    if (!this.stroke || !cp || cp.entry.command.kind !== 'stroke') return
    const layer = this.stroke.layer
    layer.active = new Set(cp.active.get(layer))
    layer.phase = cp.phase.get(layer) ?? 0
    layer.runs = cp.runs.get(layer)?.map(run => ({ ...run })) ?? []
    for (const [key, before] of cp.changes.get(layer) ?? []) {
      if (before) layer.tiles.set(key, before.clone())
      else layer.tiles.delete(key)
      layer.markShadows(key)
    }
    this.apply(cp.entry)
    for (const event of cp.entry.events) this.consume(event)
  }

  act(command: Command, touch = false, film?: Film, started = performance.now()) {
    // A command can arrive before the pen lifts. Close that mark first, so
    // its entry is complete and later samples can't extend another one.
    if (this.stroke) this.finish()
    this.resolveFlow()
    // Resolve pickup after any preceding GPU stroke has lifted, even
    // when the next pointerdown was already waiting in the input queue.
    if (command.kind === 'stroke' && command.tool === 'paint') {
      if (pickupOnly(command.brush)) {
        command = {
          ...command,
          brush: { ...command.brush, pickupOnly: true },
          oilLoad: 'oilLoad' in command ? command.oilLoad : this.oilLoad,
        }
      } else if (!('residue' in command)) command = { ...command, residue: this.carryColor(command.brush) }
    }
    const entry: Entry = { command, layer: this.selection, events: [] }
    if (this.rinsed) entry.rinsedBefore = true
    this.log.push(entry)
    const cp = this.checkpoint(entry)
    cp.film = film
    cp.bytes += film?.bytes ?? 0
    this.history.push(cp)
    if (touch) this.provisional = cp
    else {
      this.dropFuture()
      this.trim()
    }
    this.watch(cp)
    // A resident paper film is dried directly by the controller. CPU
    // fallback and ordinary project playback still apply the command.
    if (!film || command.kind !== 'dry') this.apply(entry)
    this.watch(cp)
    this.started = started
  }

  apply({ command: cmd, layer }: Entry) {
    this.selection = layer
    const s = this.current
    if (!s) throw Error('Missing layer')
    const i = this.sheets.indexOf(s)
    switch (cmd.kind) {
      case 'stroke':
        this.stroke = new Stroke(s.layer, cmd.brush, cmd.tool, this.paper, cmd.seed, cmd.residue, cmd.oilLoad)
        break
      case 'peel':
        s.layer.peel()
        break
      case 'setOil':
        setOil(s.layer)
        break
      case 'dry':
        for (const sheet of this.sheets) sheet.layer.dry()
        break
      case 'add': {
        const id = Math.max(...this.sheets.map((s) => s.id)) + 1
        this.sheets.splice(i + 1, 0, this.newSheet(id))
        this.selection = id
        break
      }
      case 'delete':
        if (this.sheets.length > 1) {
          s.layer.before = undefined
          this.sheets.splice(i, 1)
          this.selection = this.sheets[Math.max(0, i - 1)].id
        }
        break
      case 'clear':
        for (const key of s.layer.tiles.keys()) if (s.layer.touch(key).oil) s.layer.markShadows(key)
        s.layer.tiles.clear()
        s.layer.active.clear()
        s.layer.runs = []
        break
      case 'change': {
        // The eye can affect another layer. Keep the active sheet in
        // entry.layer so replay and Undo restore the drawing destination.
        const target = cmd.target === undefined ? s : this.sheets.find(sheet => sheet.id === cmd.target)
        if (!target) throw Error('Missing layer')
        if (typeof cmd.changes.visible === 'boolean') target.visible = cmd.changes.visible
        if (typeof cmd.changes.opacity === 'number') target.opacity = cmd.changes.opacity
        if (typeof cmd.changes.name === 'string') target.name = cmd.changes.name
        break
      }
      case 'lower':
      case 'raise': {
        const j = i + (cmd.kind === 'lower' ? -1 : 1)
        if (this.sheets[j]) [this.sheets[i], this.sheets[j]] = [this.sheets[j], s]
        break
      }
      case 'paper':
        this.setPaper(cmd.paper)
        break
    }
  }

  draw(p: Point, stamp = performance.now()) {
    if (!this.stroke) return
    const contact: Contact = [
      Math.round(p.x * 100) / 100,
      Math.round(p.y * 100) / 100,
      Math.round(p.pressure * 1000) / 1000,
      Math.max(0, Math.round(stamp - this.started)),
    ]
    const degrees = (v = 0) => Math.max(-90, Math.min(90, Math.round(v)))
    const sample: Sample = p.tiltX || p.tiltY ? [...contact, degrees(p.tiltX), degrees(p.tiltY)] : contact
    const events = this.log.at(-1)!.events
    // Show real brush contact immediately, even while a previous tick is
    // still computing. Keep the path in the log for autosave and replay.
    if (this.pending) this.preview ??= { start: events.length, stroke: this.stroke.preview() }
    events.push(sample)
    if (this.preview) this.preview.stroke.to(unpack(sample))
    else this.consume(sample)
  }
  finish() {
    this.resolveFlow()
    this.stroke?.finish()
    if (this.provisional) {
      this.provisional = undefined
      this.dropFuture()
      this.trim()
    }
    if (this.stroke?.tool === 'paint') {
      this.residue = this.stroke.residue
      this.oilLoad = this.stroke.oilLoad
      this.rinsed = false
    }
    this.stroke = undefined
  }
  private pending?: ReturnType<typeof transport>
  resolveFlow() {
    this.pending = undefined
    if (!this.preview) return
    // Recompute just the pen samples since the tick began, this time
    // picking up the color/relief of the committed film under the brush.
    const { start } = this.preview
    this.preview = undefined
    const events = this.log.at(-1)!.events
    for (let i = start; i < events.length; i++) this.consume(events[i])
  }

  // The log advances only at the same instant as the visible paint state.
  // Canceling work for a pen edit or a tilt change leaves no phantom steps.
  private gravity = { x: 0, y: 0 }
  private pendingWater = defaultWater
  recordFlow(water: Water, x: number, y: number, end?: number) {
    const events = this.log.at(-1)!.events
    end ??= events.length
    const last = events[end - 1]
    const e = flowSample(x, y, water)
    if (last?.length === e.length && e.every((v, i) => i === 0 || last[i] === v)) last[0]++
    else events.splice(end, 0, e)
  }
  advance(deadline: number) {
    if (!this.wet || this.future.length) return false
    const events = this.log.at(-1)?.events
    if (!events) return false
    const { x, y } = this.downhill
    if (!this.pending || x !== this.gravity.x || y !== this.gravity.y) {
      this.resolveFlow()
      this.gravity = { x, y }
      this.pendingWater = { ...this.water }
      this.pending = transport(
        this.sheets.map((s) => s.layer),
        this.paper,
        this.gravity,
        this.pendingWater,
      )
    }
    do {
      const next = this.pending.next()
      if (!next.done) continue
      const end = this.preview?.start ?? events.length
      this.resolveFlow()
      if (!next.value) return false
      this.recordFlow(this.pendingWater, x, y, end)
      return true
    } while (performance.now() < deadline)
    return false
  }
  consume(event: Flow | Sample) {
    if (event.length === 4 || event.length === 6) {
      this.stroke?.to(unpack(event))
    } else {
      const [steps, x, y] = event
      const water = flowWater(event)
      for (let i = 0; i < steps && this.wet; i++)
        for (const s of this.sheets) s.layer.step(this.paper, { x, y }, water)
    }
  }
}

export const flowDelay = 8
export const commandDelay = 110
export const pointDelay = (ms: number, last: number) => Math.max(0, Math.min(60, ms - last))

// A compressed water event may span hundreds of frames. Count the
// simulation steps inside it, one contact per pen sample, and every edit.
export function replayWork(entries: Entry[], extra: Flow[] = []) {
  let total = entries.length
  for (const e of extra) total += e[0]
  for (const entry of entries)
    for (const e of entry.events) total += e.length === 4 || e.length === 6 ? 1 : e[0]
  return total
}

// Water steps between saved states. They get sparse further back, so the
// wait for an Undo depends on its distance and not on the whole painting.
export const stateGap = (age: number) => Math.max(500, age / 4)

// The edits after which a long rebuild saves its state for the next Undo.
function waypoints({ extra, entries }: HistoryTail, total: number, first: number) {
  const stops = new Map<number, number>()
  let done = replayWork([], extra), last = 0
  for (const [i, entry] of entries.entries()) {
    done += replayWork([entry])
    const left = entries.length - i - 1
    if (!left || left > HISTORY_LIMIT + 5 || done - last < stateGap(total - done)) continue
    stops.set(done, first + i + 1)
    last = done
  }
  return stops
}

// Frame-sized batches keep long wet passages interruptible on the tablet.
// The event stream contains the exact number of physics steps, not wall time.
function* flowEvents(studio: Studio, e: Flow, rebuilding: boolean) {
  const step: Flow = [...e]
  step[0] = 1
  for (let i = 0; i < e[0]; i++) {
    if (rebuilding && !studio.wet) {
      yield e[0] - i
      return
    }
    studio.consume(step)
    yield rebuilding ? 1 : flowDelay
  }
}

// Timelapse yields the display delay. During recovery the same generator
// counts completed work, including dry intervals that can be skipped.
export function* playback(studio: Studio, log: Entry[], rebuilding = false, keepUndo = 0) {
  for (const [index, entry] of log.entries()) {
    if (index >= log.length - keepUndo) studio.remember(entry)
    studio.apply(entry)
    let ms = 0
    let end = entry.events.length - 1
    while (end >= 0 && ![4, 6].includes(entry.events[end].length)) end--
    const release = entry.events[end]
    for (const e of entry.events) {
      if (e.length === 4 || e.length === 6) {
        studio.consume(e)
        if (e === release) studio.finish()
        const dt = pointDelay(e[3], ms)
        ms = e[3]
        yield rebuilding ? 1 : dt
      } else {
        yield* flowEvents(studio, e, rebuilding)
      }
    }
    studio.finish()
    yield rebuilding ? 1 : commandDelay
  }
}

// Reject malformed input before allocating canvases or walking a stroke.
// In particular, non-finite coordinates would prevent interpolation ending.
export function validate(project: Project) {
  const { spec, log, light, tilt } = project
  const percent = (v: number) => Number.isFinite(v) && v >= 0 && v <= 100
  const validWater = (w: Water) =>
    typeof w.drips === 'boolean' && [w.diffusion, w.edge, w.drying, w.dripLength, w.dripSize].every(percent)
  const direction = (v: Vec) => Number.isFinite(v.x) && Number.isFinite(v.y) && Math.hypot(v.x, v.y) < 1.001
  if (
    project.version !== 1 ||
    (project.oilLoad !== undefined && !validOilLoad(project.oilLoad)) ||
    (project.rinsed !== undefined && typeof project.rinsed !== 'boolean') ||
    (project.speed !== undefined && ![0, 1, 2, 4, 8].includes(project.speed)) ||
    !Array.isArray(log) ||
    (project.undoStart !== undefined && (!Number.isInteger(project.undoStart) ||
      project.undoStart < 0 || project.undoStart > log.length)) ||
    !Object.hasOwn(papers, spec.paper) ||
    typeof spec.name !== 'string' ||
    typeof spec.sample !== 'boolean' ||
    !direction(light) ||
    !direction(tilt) ||
    !validWater(project.water ?? defaultWater) ||
    !percent(light.reflection) ||
    !percent(light.shadow) ||
    !percent(light.depth ?? 50) ||
    !percent(light.polish ?? 68) ||
    !Object.hasOwn(environments, light.environment ?? 'studio') ||
    ![spec.width, spec.height].every((n) => Number.isInteger(n) && n > 0 && n <= 3600) ||
    spec.width * spec.height > 6000000
  )
    throw Error('Invalid painting')
  // Track which layers exist as apply() will, so a missing one fails here
  // rather than after a long replay. Their order can't affect that, and an
  // add takes the highest live id plus one. Each holds a full-size canvas.
  const live = new Set([1])
  let top = 1
  for (const { command: cmd, events, gpu, gpuBrush, layer, rinsedBefore } of log) {
    if (rinsedBefore !== undefined && rinsedBefore !== true) throw Error('Invalid brush state')
    if (gpuBrush !== undefined && typeof gpuBrush !== 'boolean') throw Error('Invalid brush hint')
    if (gpu !== undefined && typeof gpu !== 'boolean') throw Error('Invalid renderer hint')
    if (!Array.isArray(events)) throw Error('Missing stroke data')
    switch (cmd.kind) {
      case 'stroke': {
        const b = cmd.brush
        if (
          !['paint', 'wet', 'lift', 'dry', 'blow', 'erase', 'smudge', 'mask'].includes(cmd.tool) ||
          // A missing or text seed turns split loads and impasto into NaN.
          !Number.isFinite(cmd.seed) ||
          !['watercolor', 'oil'].includes(b.medium) ||
          !Object.hasOwn(brushes, b.shape) ||
          (cmd.tool === 'mask' && b.medium !== 'watercolor') ||
          (b.shape === 'rigger' && (b.medium !== 'watercolor' || cmd.tool !== 'paint')) ||
          (b.contactVersion !== undefined && b.contactVersion !== 2 && b.contactVersion !== 3) ||
          !Number.isFinite(b.size) ||
          b.size < 1 ||
          b.size > 350 ||
          !/^#[a-f0-9]{6}$/i.test(b.color) ||
          ![
            b.water,
            b.thickness,
            b.load,
            b.smooth,
            b.strength ?? 72,
            b.power ?? 100,
            b.texture ?? 0,
            b.stiffness ?? 0,
            b.lift ?? 0,
            b.balance ?? 0,
            b.pickup ?? 0,
            b.drag ?? 0,
            b.flakes ?? 100,
            b.polish ?? 100,
            b.granulation ?? 0,
            b.grainDensity ?? 0,
            b.bristles ?? 0,
          ].every(percent) ||
          !Object.hasOwn(blades, b.blade ?? 'round') ||
          (b.target !== undefined && !['both', 'wash', 'oil'].includes(b.target)) ||
          (b.smear !== undefined && !Object.hasOwn(smears, b.smear)) ||
          !Number.isFinite(b.angle ?? 0) ||
          Math.abs(b.angle ?? 0) > 60 ||
          !Number.isFinite(b.roll ?? 0) ||
          Math.abs(b.roll ?? 0) > 100 ||
          (b.split !== undefined && !/^#[a-f0-9]{6}$/i.test(b.split)) ||
          (b.scrape !== undefined && typeof b.scrape !== 'boolean') ||
          (b.limited !== undefined && typeof b.limited !== 'boolean') ||
          (b.pickupOnly !== undefined && (b.pickupOnly !== true || cmd.tool !== 'paint' || !pickupOnly(b))) ||
          (cmd.oilLoad !== undefined && (!b.pickupOnly || !validOilLoad(cmd.oilLoad))) ||
          (cmd.residue && !validResidue(cmd.residue))
        )
          throw Error('Invalid brush')
        break
      }
      case 'change':
        if (cmd.target !== undefined && !live.has(cmd.target)) throw Error('Missing layer')
        if (cmd.changes.visible !== undefined && typeof cmd.changes.visible !== 'boolean') throw Error('Invalid visibility')
        if (cmd.changes.opacity !== undefined && !percent(cmd.changes.opacity)) throw Error('Invalid opacity')
        break
      case 'paper':
        if (!Object.hasOwn(papers, cmd.paper)) throw Error('Unknown surface')
        break
      case 'peel':
      case 'setOil':
      case 'dry':
      case 'clear':
      case 'lower':
      case 'raise':
      case 'add':
      case 'delete':
        break
      default:
        throw Error('Unknown command')
    }
    for (const e of events) {
      if (!Array.isArray(e) || !e.every(Number.isFinite)) throw Error('Invalid sample')
      if (e.length === 3 || e.length === 8) {
        if (
          !Number.isSafeInteger(e[0]) ||
          e[0] < 0 ||
          !direction({ x: e[1], y: e[2] }) ||
          (e.length === 8 && ((e[7] < 0 && e[7] !== -1) || !validWater(flowWater(e))))
        )
          throw Error('Invalid clock')
      } else if (
        (e.length !== 4 && e.length !== 6) ||
        (e.length === 6 && (Math.abs(e[4]) > 90 || Math.abs(e[5]) > 90)) ||
        cmd.kind !== 'stroke' ||
        Math.abs(e[0]) > 1e6 ||
        Math.abs(e[1]) > 1e6 ||
        e[2] < 0 ||
        e[2] > 1 ||
        e[3] < 0
      )
        throw Error('Invalid point')
    }
    if (!live.has(layer)) throw Error('Missing layer')
    if (cmd.kind === 'add') {
      live.add(++top)
      // 8 GiB of canvas: no browser opens it, and each costs a full allocation.
      if (live.size * spec.width * spec.height > 2 ** 31) throw Error('Too many layers')
    } else if (cmd.kind === 'delete' && live.size > 1) {
      live.delete(layer)
      while (!live.has(top)) top--
    }
  }
  if (!live.has(project.selection)) throw Error('Missing layer')
}

export async function restore(project: Project, options: RestoreOptions = {}): Promise<Studio> {
  validate(project)
  if (project.spec.sample) await loadSample()
  const { signal, states, keepUndo = 0 } = options
  const near = await states?.nearest(project, keepUndo).catch(() => undefined)
  signal?.throwIfAborted()
  return near
    ? rebuild(near.studio, project, near.tail, options)
    : rebuild(new Studio(project.spec), project, { extra: [], entries: project.log }, options)
}

export async function rebuild(studio: Studio, project: Project, tail: HistoryTail, options: RestoreOptions) {
  const { extra, entries } = tail
  const { signal, progress, accelerate, keepUndo, states } = options
  const total = replayWork(entries, extra)
  const first = project.log.length - entries.length
  const stops = states && waypoints(tail, total, first)
  if (accelerate) {
    try {
      if (await accelerate(studio, project, tail, { ...options, stops }, total)) return complete(studio, project)
    } catch (error) {
      signal?.throwIfAborted()
      console.warn('Could not restore on the GPU, replaying on the CPU.', error)
      return restore(project, { signal, progress, keepUndo, states })
    }
  }
  let done = 0
  let t = performance.now()
  function* steps() {
    for (const e of extra) yield* flowEvents(studio, e, true)
    yield* playback(studio, entries, true, keepUndo)
  }
  // A MessageChannel yields to input without the nested timeout penalty.
  const tasks = new MessageChannel()
  try {
    for (const n of steps()) {
      done += n
      const edits = stops?.get(done)
      if (edits) await states!.save(studio, { ...project, log: project.log.slice(0, edits) }).catch(() => {})
      if (performance.now() - t < 16) continue
      progress?.(done / total)
      await new Promise<void>((resolve) => {
        tasks.port1.onmessage = () => resolve()
        tasks.port2.postMessage(0)
      })
      signal?.throwIfAborted()
      t = performance.now()
    }
  } finally {
    tasks.port1.close()
    tasks.port2.close()
  }
  return complete(studio, project)
}

function complete(studio: Studio, project: Project) {
  studio.log = project.log
  studio.restoreHistory(project.undoStart)
  // rinse() also empties the load, so let a saved load win.
  if (project.rinsed) studio.rinse()
  if (project.oilLoad) studio.oilLoad = project.oilLoad
  studio.speed = project.speed ?? 1
  studio.light = project.light
  studio.water = { ...defaultWater, ...project.water }
  studio.tilt = project.tilt
  studio.selection = project.selection
  if (!studio.current) throw Error('Missing layer')
  return studio
}
