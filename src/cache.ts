// The stroke log is portable and sufficient to rebuild a painting. This
// optional local cache also stores the latest pixel state for instant resume.
// A single IndexedDB transaction commits the manifest and changed tiles.
import { Tile, type Run } from './paint.ts'
import { Studio } from './studio.ts'
import { bounded, remainingHistory } from './recovery.ts'
import type { Project, Sheet } from './studio.ts'
import type { Paper, Residue } from './materials.ts'

// Keep a cached image in sync with what replaying its strokes will paint.
const ENGINE_VERSION = 9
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
let database: Promise<IDBDatabase> | undefined
let lastGeneration: string | undefined
let last: Map<string, { tile: Tile; revision: number }> | undefined

function db() {
  return (database ??= bounded(
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(CACHE, 1)
      request.onupgradeneeded = () => request.result.createObjectStore('studio')
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(Error('Storage is busy'))
      request.onsuccess = () => {
        request.result.onversionchange = () => {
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

async function readSnapshot(project: Project) {
  const con = await db()
  const store = con.transaction('studio').objectStore('studio')
  const saved: Manifest | undefined = await request(store.get('manifest'))
  // Rebuild previous oil and watercolor contacts from their recorded strokes.
  if (saved?.engine !== ENGINE_VERSION) return
  const tail = remainingHistory(JSON.parse(saved.log), project)
  if (!tail) return
  const records = await request<StoredTile[]>(store.getAll(IDBKeyRange.bound('t', 'u', false, true)))
  return { saved, records, tail }
}

export async function resume(project: Project, signal?: AbortSignal) {
  const snapshot = await bounded(readSnapshot(project), 4000)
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
  const previous = new Map<string, { tile: Tile; revision: number }>()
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
      previous.set(k, { tile, revision: 0 })
    }
    return s
  })
  last = previous
  lastGeneration = saved.generation
  return { studio, tail, refresh: tail.extra.length > 0 || tail.entries.length > 0 }
}

export async function cache(studio: Studio, log: string, expected: string) {
  const con = await db()
  const transaction = con.transaction('studio', 'readwrite')
  const store = transaction.objectStore('studio')
  // A second tab can replace the shared cache while we paint. Read its
  // generation inside this write transaction before reusing any tiles.
  const savedGeneration = await request(store.get('generation'))
  if (JSON.stringify(studio.project) !== expected) return
  const previous = savedGeneration && savedGeneration === lastGeneration ? last : undefined
  const generation = Date.now() + '-' + Math.random()
  if (!previous) store.clear()
  const now = new Map<string, { tile: Tile; revision: number }>()
  const sheets = studio.sheets.map(({ id, name, visible, opacity, layer }) => {
    for (const [key, tile] of layer.tiles) {
      const k = 't' + id + '-' + key
      const saved = previous?.get(k)
      if (tile !== saved?.tile || saved.revision !== tile.revision) {
        const { x, y, data, wind, raised, oil, ground, stain, intercoat, body, damp, traps, edges, masked } = tile
        store.put({ x, y, data, wind, raised, oil, ground, stain, intercoat, body, damp, traps, edges, masked }, k)
      }
      now.set(k, { tile, revision: tile.revision })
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
  if (previous) for (const k of previous.keys()) if (!now.has(k)) store.delete(k)
  store.put(generation, 'generation')
  const manifest: Manifest = { generation, engine: ENGINE_VERSION, log, sheets, paper: studio.paper, residue: studio.residue }
  store.put(manifest, 'manifest')
  // An enqueued write is not durable yet. macOS waits for the last
  // transaction to commit before terminating its web view.
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => {
      last = now
      lastGeneration = generation
      resolve()
    }
    transaction.onabort = () => {
      last = undefined
      reject(transaction.error)
    }
  })
  return true
}
