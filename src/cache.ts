// The stroke log is portable and sufficient to rebuild a painting. This
// optional local cache also stores the latest pixel state for instant resume.
// A single IndexedDB transaction commits the manifest and changed tiles.
import { Tile, type Run } from './paint.ts'
import { Studio } from './studio.ts'
import { bounded, remainingHistory, serializeProject } from './recovery.ts'
import type { Project, Sheet } from './studio.ts'
import type { Paper, Residue } from './materials.ts'

// Keep a cached image in sync with what replaying its strokes will paint.
const ENGINE_VERSION = 11
type Manifest = {
  generation?: string
  engine: typeof ENGINE_VERSION
  log: string
  paper: Paper
  residue?: Residue
  sheets: (Pick<Sheet, 'id' | 'name' | 'visible' | 'opacity'> & {
    active: number[]
    runs: Run[]
    phase?: number
    keys: number[]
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
type Slot = { id: number; bytes: number; generation: string }
const paintingKeys = (id: number) => IDBKeyRange.bound([id, 'manifest'], [id, 'u'])
let database: Promise<IDBDatabase> | undefined
let lastGeneration: string | undefined
// A closed painting may have hundreds of MB of pigment. Its snapshot
// bookkeeping must not keep those buffers alive while another one is open.
type TileIndex = Map<string, { tile: WeakRef<Tile>; revision: number }>
let last: TileIndex | undefined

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
          last = undefined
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

async function readSnapshot(project: Project, id: number) {
  const con = await db()
  const store = con.transaction('studio').objectStore('studio')
  const saved: Manifest | undefined = await request(store.get([id, 'manifest']))
  // Rebuild previous oil and watercolor contacts from their recorded strokes.
  if (saved?.engine !== ENGINE_VERSION) return
  const tail = saved.log === serializeProject(project)
    ? { extra: [], entries: [] }
    : remainingHistory(JSON.parse(saved.log), project)
  if (!tail) return
  const records = await request<StoredTile[]>(store.getAll(IDBKeyRange.bound([id, 't'], [id, 'u'])))
  return { saved, records, tail }
}

export async function resume(project: Project, id: number, signal?: AbortSignal) {
  const snapshot = await bounded(readSnapshot(project, id), 4000)
  signal?.throwIfAborted()
  if (!snapshot) return
  const { saved, records, tail } = snapshot
  const studio = new Studio({ ...project.spec, sample: false, paper: saved.paper })
  studio.spec = project.spec
  studio.residue = saved.residue
  studio.light = project.light
  studio.tilt = project.tilt
  studio.selection = project.selection
  const keys = saved.sheets.flatMap((s) => s.keys.map((k) => 't' + s.id + '-' + k)).sort()
  if (keys.length !== records.length) return
  const tiles = new Map(keys.map((key, i) => [key, records[i]]))
  const previous: TileIndex = new Map()
  studio.sheets = saved.sheets.map(({ id, name, visible, opacity, active, runs, phase, keys }, i) => {
    const s = i === 0 ? studio.sheets[0] : studio.newSheet(id)
    Object.assign(s, { id, name, visible, opacity })
    s.layer.active = new Set(active)
    s.layer.runs = runs
    s.layer.phase = phase ?? 0
    for (const key of keys) {
      const k = 't' + id + '-' + key
      const pixel = tiles.get(k)!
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
      previous.set(k, { tile: new WeakRef(tile), revision: tile.revision })
    }
    return s
  })
  last = previous
  lastGeneration = saved.generation
  return { studio, tail, refresh: tail.extra.length > 0 || tail.entries.length > 0 }
}

export async function cache(studio: Studio, log: string, cardId: number) {
  const con = await db()
  const transaction = con.transaction('studio', 'readwrite')
  const store = transaction.objectStore('studio')
  // A second tab can replace the shared cache while we paint. Read its
  // generation inside this write transaction before reusing any tiles.
  const slots: Slot[] | undefined = await request(store.get('slots'))
  const savedGeneration = slots?.find(slot => slot.id === cardId)?.generation
  // A new GPU tick or dab can land while the log write or this transaction
  // waits. The log can match even though the CPU tiles still predate it.
  if (studio.activeStroke || studio.live?.blocked || studio.live?.unsynced || serializeProject(studio.project) !== log)
    return
  const previous = savedGeneration && savedGeneration === lastGeneration ? last : undefined
  const generation = Date.now() + '-' + Math.random()
  if (!slots) store.clear()
  else if (!previous && savedGeneration) store.delete(paintingKeys(cardId))
  let bytes = log.length * 2
  const now: TileIndex = new Map()
  const sheets = studio.sheets.map(({ id, name, visible, opacity, layer }) => {
    for (const [key, tile] of layer.tiles) {
      bytes += tile.bytes
      const k = 't' + id + '-' + key
      const saved = previous?.get(k)
      if (saved && tile === saved.tile.deref() && saved.revision === tile.revision) {
        now.set(k, saved)
      } else {
        const { x, y, data, wind, raised, oil, ground, stain, intercoat, body, damp, traps, edges, masked } = tile
        store.put({ x, y, data, wind, raised, oil, ground, stain, intercoat, body, damp, traps, edges, masked }, [cardId, k])
        now.set(k, { tile: new WeakRef(tile), revision: tile.revision })
      }
    }
    return {
      id,
      name,
      visible,
      opacity,
      keys: [...layer.tiles.keys()],
      active: [...layer.active],
      runs: layer.runs,
      phase: layer.phase,
    }
  })
  if (previous) for (const k of previous.keys()) if (!now.has(k)) store.delete([cardId, k])
  const keep = [{ id: cardId, generation, bytes }]
  for (const slot of slots ?? []) {
    if (slot.id === cardId) continue
    if (keep.length === 1 && bytes + slot.bytes <= PAIR_BUDGET) keep.push(slot)
    else store.delete(paintingKeys(slot.id))
  }
  store.put(keep, 'slots')
  const manifest: Manifest = { generation, engine: ENGINE_VERSION, log, sheets, paper: studio.paper, residue: studio.residue }
  store.put(manifest, [cardId, 'manifest'])
  // An enqueued write is not durable yet. macOS waits for the last
  // transaction to commit before terminating its web view.
  await committed(transaction)
  last = now
  lastGeneration = generation
  return true
}
