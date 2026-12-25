// The stroke log is portable and sufficient to rebuild a painting. This
// optional local cache also stores the latest pixel state for instant resume.
// A single IndexedDB transaction commits the manifest and changed tiles.
import { Tile, type Layer, type Run } from './paint.ts'
import { HISTORY_LIMIT, Studio, replayWork, stateGap } from './studio.ts'
import { bounded, remainingHistory, serializeProject, type HistoryTail } from './recovery.ts'
import type { Project, Sheet } from './studio.ts'
import type { Paper, Residue } from './materials.ts'

// Keep a cached image in sync with what replaying its strokes will paint.
const ENGINE_VERSION = 12
type Manifest = {
  engine: typeof ENGINE_VERSION
  log: string
  paper: Paper
  residue?: Residue
  sheets: (Pick<Sheet, 'id' | 'name' | 'visible' | 'opacity'> & {
    active: number[]
    runs: Run[]
    phase?: number
    // The full step count, while the GPU held this sheet.
    clock?: number
    keys: number[]
    // Records of these tiles. Older caches have one record for each key.
    names?: string[]
  })[]
}
type StoredTile = Pick<
  Tile,
  'x' | 'y' | 'data' | 'wind' | 'raised' | 'oil' | 'ground' | 'stain' | 'intercoat' | 'body' | 'damp' | 'traps' | 'edges' | 'masked'
>
const CACHE = 'drip-resume-1'
// Keep one more recent painting only when both fit. A single large
// painting can still resume, and the gallery itself has no count limit.
const PAIR_BUDGET = 128 * 1024 * 1024
// Earlier states of a painting, so a long Undo replays only its last part.
// They share the records of every tile that did not change in between.
const PAST_BUDGET = 256 * 1024 * 1024
type Snapshot = { engine: number; generation: string; edits: number; work: number; tiles: Map<string, number> }
type Slot = { id: number; bytes: number; snapshots?: Snapshot[] }
const stale = (s: Snapshot) => s.engine !== ENGINE_VERSION
const paintingKeys = (id: number) => IDBKeyRange.bound([id, 'manifest'], [id, 'u'])
let database: Promise<IDBDatabase> | undefined
// The record that holds a tile, as long as its revision is the same.
const stored = new WeakMap<Tile, { id: number; name: string; revision: number }>()

function records(snapshots: Snapshot[]) {
  const all = new Map<string, number>()
  for (const { tiles } of snapshots) for (const [name, bytes] of tiles) all.set(name, bytes)
  return all
}
const size = (tiles: Map<string, number>) => [...tiles.values()].reduce((sum, n) => sum + n, 0)

// Thin out older snapshots, in order. One beyond the limit of Undo is enough.
export function thin(all: Snapshot[]) {
  const latest = all.at(-1)!
  const unreachable = all.filter(s => s.edits < latest.edits - HISTORY_LIMIT).length
  for (let scale = 1; ; scale *= 2) {
    const kept: Snapshot[] = []
    let from = 0
    for (const s of all.slice(Math.max(0, unreachable - 1), -1)) {
      if (s.work - from < scale * stateGap(latest.work - s.work)) continue
      kept.push(s)
      from = s.work
    }
    kept.push(latest)
    if (kept.length === 1 || size(records(kept)) <= PAST_BUDGET) return kept
  }
}

function db() {
  return (database ??= bounded(
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(CACHE, 1)
      request.onupgradeneeded = () => request.result.createObjectStore('studio')
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(Error('Storage is busy'))
      request.onsuccess = () => {
        request.result.onversionchange = request.result.onclose = () => {
          request.result.close()
          database = undefined
        }
        resolve(request.result)
      }
    }),
    1800,
  ))
}

function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((ok, fail) => {
    req.onsuccess = () => ok(req.result)
    req.onerror = () => fail(req.error)
  })
}

function committed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
}

// Only disposable pixels and their verification data live in this store.
export async function discardCache(id?: number) {
  const con = await db()
  const tx = con.transaction('studio', 'readwrite')
  const store = tx.objectStore('studio')
  if (id === undefined) store.clear()
  else {
    const slots: Slot[] | undefined = await request(store.get('slots'))
    if (!slots) return
    store.delete(paintingKeys(id))
    store.put(slots.filter(slot => slot.id !== id), 'slots')
  }
  await committed(tx)
}

// Find the newest state that leads to this project. An Undo asks to keep
// some edits before it too, so go back further while that stays cheap.
async function readSnapshot(project: Project, id: number, keepUndo: number) {
  const con = await db()
  const store = con.transaction('studio').objectStore('studio')
  const slots: Slot[] | undefined = await request(store.get('slots'))
  const snapshots = slots?.find(slot => slot.id === id)?.snapshots
  const names = snapshots
    ? snapshots.filter(s => s.edits <= project.log.length).map(s => 'manifest-' + s.generation).reverse()
    : ['manifest']
  let found: { saved: Manifest; tail: HistoryTail } | undefined
  for (const name of names) {
    const saved: Manifest | undefined = await request(store.get([id, name]))
    // Rebuild previous oil and watercolor contacts from their recorded strokes.
    if (saved?.engine !== ENGINE_VERSION) continue
    const tail = saved.log === serializeProject(project)
      ? { extra: [], entries: [] }
      : remainingHistory(JSON.parse(saved.log), project)
    if (!tail || (found && replayWork(tail.entries, tail.extra) > 2 * stateGap(0))) continue
    found = { saved, tail }
    if (tail.entries.length >= keepUndo) break
  }
  if (!found) return
  const { saved, tail } = found
  // The first stroke is just as good a start for a short painting.
  if (tail.entries.length < keepUndo && replayWork(project.log) <= 2 * stateGap(0)) return
  const tiles = await Promise.all(saved.sheets.map(({ id: sheet, keys, names }) =>
    Promise.all(keys.map((key, i) =>
      request<StoredTile | undefined>(store.get([id, names ? names[i] : 't' + sheet + '-' + key]))))))
  return { saved, tiles, tail }
}

export async function resume(project: Project, id: number, signal?: AbortSignal, keepUndo = 0) {
  const snapshot = await bounded(readSnapshot(project, id, keepUndo), 4000)
  signal?.throwIfAborted()
  if (!snapshot) return
  const { saved, tiles, tail } = snapshot
  if (!tiles.flat().every(Boolean)) return
  const studio = new Studio({ ...project.spec, sample: false, paper: saved.paper })
  studio.spec = project.spec
  studio.residue = saved.residue
  studio.light = project.light
  studio.tilt = project.tilt
  studio.selection = project.selection
  studio.sheets = saved.sheets.map(({ id: sheet, name, visible, opacity, active, runs, phase, clock, keys, names }, i) => {
    const s = i === 0 ? studio.sheets[0] : studio.newSheet(sheet)
    Object.assign(s, { id: sheet, name, visible, opacity })
    s.layer.active = new Set(active)
    s.layer.runs = runs
    s.layer.phase = phase ?? 0
    if (clock !== undefined) tail.clock = { layer: s.layer, tick: clock }
    for (const [j, key] of keys.entries()) {
      const pixel = tiles[i][j]!
      const tile = new Tile(pixel.x, pixel.y, pixel.data)
      tile.raised = pixel.raised
      tile.wind = pixel.wind
      tile.oil = pixel.oil
      tile.ground = pixel.ground
      tile.stain = pixel.stain
      tile.intercoat = pixel.intercoat
      tile.body = pixel.body
      tile.damp = pixel.damp
      tile.traps = pixel.traps
      tile.masked = !!pixel.masked
      tile.edges = pixel.edges
      s.layer.tiles.set(key, tile)
      s.layer.invalidate(key)
      if (tile.oil) s.layer.markShadows(key)
      if (names) stored.set(tile, { id, name: names[j], revision: tile.revision })
    }
    return s
  })
  return { studio, tail, refresh: tail.extra.length > 0 || tail.entries.length > 0 }
}

export function cache(studio: Studio, log: string, cardId: number) {
  // A new GPU tick or dab can land while the log write or this transaction
  // waits. The log can match even though the CPU tiles still predate it.
  const current = () => !studio.activeStroke && !studio.live?.blocked && !studio.live?.unsynced &&
    serializeProject(studio.project) === log
  return write(studio, studio.project, cardId, layer => studio.live?.clock(layer), current)
}

// Save a state that a rebuild passes through. Later ones stay as they are.
export function cachePassing(studio: Studio, project: Project, cardId: number, clock: HistoryTail['clock']) {
  return write(studio, project, cardId, layer => clock?.layer === layer ? clock.tick : undefined)
}

async function write(studio: Studio, project: Project, cardId: number,
  clock: (layer: Layer) => number | undefined, current?: () => boolean) {
  const con = await db()
  const transaction = con.transaction('studio', 'readwrite')
  const store = transaction.objectStore('studio')
  // A second tab can replace the shared cache while we paint. Read its
  // records inside this write transaction before reusing any tiles.
  const slots: Slot[] | undefined = await request(store.get('slots'))
  const slot = slots?.find(slot => slot.id === cardId)
  if (current && !current()) return
  const generation = Date.now() + '-' + Math.random()
  if (!slots) store.clear()
  else if (!slot?.snapshots) store.delete(paintingKeys(cardId))
  const before = slot?.snapshots ?? []
  // Another version can't use its states. They would only crowd out new ones.
  const past = before.filter(s => !stale(s))
  const old = records(past)
  const tiles = new Map<string, number>()
  const sheets = studio.sheets.map(({ id, name, visible, opacity, layer }) => ({
    id,
    name,
    visible,
    opacity,
    keys: [...layer.tiles.keys()],
    names: Array.from(layer.tiles, ([key, tile]) => {
      const saved = stored.get(tile)
      let name = saved?.name
      if (!name || saved!.id !== cardId || saved!.revision !== tile.revision || !old.has(name)) {
        name = 't' + id + '-' + key + '-' + generation
        const { x, y, data, wind, raised, oil, ground, stain, intercoat, body, damp, traps, edges, masked } = tile
        store.put({ x, y, data, wind, raised, oil, ground, stain, intercoat, body, damp, traps, edges, masked }, [cardId, name])
        stored.set(tile, { id: cardId, name, revision: tile.revision })
      }
      tiles.set(name, tile.bytes)
      return name
    }),
    active: [...layer.active],
    runs: layer.runs,
    phase: layer.phase,
    clock: clock(layer),
  }))
  const log = serializeProject(project)
  const state = { engine: ENGINE_VERSION, generation, edits: project.log.length, work: replayWork(project.log), tiles }
  // After an Undo, the states it left behind lead nowhere.
  const all = current
    ? [...past.filter(s => s.work < state.work && s.edits <= state.edits), state]
    : [...past, state].sort((a, b) => a.work - b.work)
  const snapshots = thin(all)
  const used = records(snapshots)
  for (const name of records([...before, state]).keys()) if (!used.has(name)) store.delete([cardId, name])
  for (const s of before) if (!snapshots.includes(s)) store.delete([cardId, 'manifest-' + s.generation])
  const bytes = log.length * 2 + size(snapshots.at(-1)!.tiles)
  const keep: Slot[] = [{ id: cardId, bytes, snapshots }]
  for (const slot of slots ?? []) {
    if (slot.id === cardId) continue
    if (keep.length === 1 && bytes + slot.bytes <= PAIR_BUDGET && !slot.snapshots?.some(stale)) keep.push(slot)
    else store.delete(paintingKeys(slot.id))
  }
  store.put(keep, 'slots')
  if (snapshots.includes(state)) {
    const manifest: Manifest = { engine: ENGINE_VERSION, log, sheets, paper: studio.paper, residue: studio.residue }
    store.put(manifest, [cardId, 'manifest-' + generation])
  }
  // An enqueued write is not durable yet. macOS waits for the last
  // transaction to commit before terminating its web view.
  await committed(transaction)
  return true
}
