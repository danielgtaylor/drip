// Gallery metadata is small. Each stroke log lives in its own record,
// apart from the disposable rendering cache.
import { bounded } from './recovery.ts'

export type Card = {
  id: number
  revision: number
  name: string
  saved: number
  preview?: string
  copy?: boolean
  sourceName?: string
}
export type Painting = { card: Card; log: string }
type Draft = { name: string; log: string; preview?: string; sourceName?: string }
type Stores = { cards: IDBObjectStore; logs: IDBObjectStore; settings: IDBObjectStore }

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((ok, fail) => {
    request.onsuccess = () => ok(request.result)
    request.onerror = () => fail(request.error)
  })
}

function connect(name: string, setup: (db: IDBDatabase) => void) {
  return bounded(new Promise<IDBDatabase>((ok, fail) => {
    const req = indexedDB.open(name, 1)
    req.onupgradeneeded = () => setup(req.result)
    req.onerror = () => fail(req.error)
    req.onblocked = () => fail(Error('Storage is busy'))
    req.onsuccess = () => ok(req.result)
  }), 3000)
}

// Read both earlier storage formats. Leave the originals untouched.
export async function legacyPaintings() {
  const logs = new Set<string>()
  const small = localStorage.getItem('drip.painting.v1')
  let large: string | undefined
  if (localStorage.getItem('drip.painting.overflow') !== null) {
    const old = await connect('drip-autosave-1', db => db.createObjectStore('autosave'))
    try {
      const req = old.transaction('autosave').objectStore('autosave').get('painting')
      const record = await bounded(result(req), 3000)
      if (typeof record?.log === 'string') large = record.log
    } finally {
      old.close()
    }
  }
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key?.startsWith('drip.recovery.')) {
      const log = localStorage.getItem(key)
      if (log) logs.add(log)
    }
  }
  // Import the active painting last so it opens first.
  for (const log of [small, large]) if (log) {
    logs.delete(log)
    logs.add(log)
  }
  return [...logs]
}

async function insert(stores: Stores, draft: Draft, previous?: Card, copy = false) {
  const card = {
    ...(previous && { id: previous.id }),
    name: draft.name,
    saved: Date.now(),
    revision: (previous?.revision ?? 0) + 1,
    preview: draft.preview ?? previous?.preview,
    copy: previous?.copy || copy,
    sourceName: draft.sourceName ?? previous?.sourceName,
  }
  const id = Number(await result(stores.cards.put(card)))
  stores.logs.put(draft.log, id)
  stores.settings.put(id, 'last')
  return { ...card, id }
}

export class Library {
  private connection?: Promise<IDBDatabase>
  private name: string
  constructor(name = 'drip-paintings') {
    this.name = name
  }

  private db() {
    return this.connection ??= connect(this.name, db => {
      db.createObjectStore('cards', { keyPath: 'id', autoIncrement: true })
      db.createObjectStore('logs')
      db.createObjectStore('settings')
    }).then(db => {
      db.onversionchange = db.onclose = () => {
        db.close()
        this.connection = undefined
      }
      return db
    }).catch(error => {
      this.connection = undefined
      throw error
    })
  }

  // Only await requests on this transaction inside run(). A write counts
  // as saved when the transaction commits, including the quota check.
  private async transaction<T>(mode: IDBTransactionMode, run: (s: Stores) => Promise<T>) {
    const tx = (await this.db()).transaction(['cards', 'logs', 'settings'], mode)
    const done = new Promise<void>((ok, fail) => {
      tx.oncomplete = () => ok()
      tx.onabort = () => fail(tx.error ?? Error('Storage interrupted'))
    })
    const task = run({
      cards: tx.objectStore('cards'), logs: tx.objectStore('logs'), settings: tx.objectStore('settings'),
    })
    try {
      const [value] = await bounded(Promise.all([task, done]), 5000)
      return value
    } catch (error) {
      try { tx.abort() } catch {}
      throw error
    }
  }

  async migrate() {
    const imported = ({ settings }: Stores) => result(settings.get('imported'))
    if (await this.transaction('readonly', imported)) return
    const logs = await legacyPaintings()
    await this.transaction('readwrite', async stores => {
      if (await imported(stores)) return
      for (const log of logs) {
        let name = 'Recovered painting'
        try {
          const title = JSON.parse(log).spec.name
          if (typeof title === 'string' && title) name = title
        } catch {} // Even a damaged log can be downloaded from the gallery.
        await insert(stores, { name, log })
      }
      stores.settings.put(true, 'imported')
    })
  }

  list(): Promise<Card[]> {
    return this.transaction('readonly', async ({ cards }) => {
      const all: Card[] = await result(cards.getAll())
      return all.sort((a, b) => b.saved - a.saved || b.id - a.id)
    })
  }

  read(id?: number): Promise<Painting | undefined> {
    return this.transaction('readonly', async ({ cards, logs, settings }) => {
      const key = id ?? await result(settings.get('last'))
      if (!key) return
      const card: Card | undefined = await result(cards.get(key))
      if (!card) return
      const log = await result(logs.get(key))
      if (typeof log !== 'string') throw Error('Missing stroke history')
      return { card, log }
    })
  }

  // Compare and write within one transaction. When two tabs edit the
  // same revision, the second writer continues in its own copy.
  write(base: Card | undefined, draft: Draft) {
    return this.transaction('readwrite', async stores => {
      const current: Card | undefined = base && await result(stores.cards.get(base.id))
      if (!base || current?.revision === base.revision) return insert(stores, draft, current)
      if (current && await result(stores.logs.get(current.id)) === draft.log) return current
      return insert(stores, draft, undefined, true)
    })
  }

  // Refreshing a thumbnail is not an edit. A tab viewing an older copy
  // must never replace another tab's strokes or its newer thumbnail.
  updatePreview(card: Card, preview: string) {
    return this.transaction('readwrite', async ({ cards }) => {
      const current = await result(cards.get(card.id))
      if (current?.revision === card.revision) cards.put({ ...current, preview })
    })
  }

  remove(card: Card) {
    return this.transaction('readwrite', async ({ cards, logs, settings }) => {
      const current = await result(cards.get(card.id))
      if (current?.revision !== card.revision) throw Error('Painting changed in another tab')
      cards.delete(card.id)
      logs.delete(card.id)
      if (await result(settings.get('last')) === card.id) {
        const remaining: Card[] = await result(cards.getAll())
        settings.put(remaining.sort((a, b) => b.saved - a.saved)[0]?.id ?? null, 'last')
      }
    })
  }
}

export const library = new Library()
