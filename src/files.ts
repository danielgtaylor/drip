import { cache, discardCache, resume } from './cache.ts'
import { canvas, rebuild, loadSample, starter, Studio, validate } from './studio.ts'
import type { Project } from './studio.ts'
import { bounded, serializeProject, type RestoreOptions } from './recovery.ts'
import { library, type Card, type Painting } from './library.ts'

const tabKey = 'drip.open'
let halted = false
let snapshots = Promise.resolve()
let lowSpace = false
let active: Studio | undefined

type DocumentState = {
  card?: Card
  sourceName?: string
  durable?: string
  cached?: string
  tail: Promise<boolean>
  lastPreview: number
  stalePreview?: boolean
}
const documents = new WeakMap<Studio, DocumentState>()
function documentFor(studio: Studio) {
  let state = documents.get(studio)
  if (!state) {
    state = { tail: Promise.resolve(true), lastPreview: -Infinity }
    documents.set(studio, state)
  }
  return state
}

export const currentCard = (studio: Studio) => documentFor(studio).card
// Keep just the imported basename in the local gallery. Never include a
// device path or the source filename in the portable painting.
export function importedFrom(studio: Studio, name?: string) {
  const doc = documentFor(studio)
  if (name) doc.sourceName = name.split(/[\\/]/).pop()
  return doc.sourceName ?? doc.card?.sourceName
}

function remember(id?: number) {
  try {
    if (id) sessionStorage.setItem(tabKey, String(id))
    else sessionStorage.removeItem(tabKey)
  } catch {} // The last saved painting still opens without sessionStorage.
}

export function activate(studio: Studio) {
  active = studio
  remember(currentCard(studio)?.id)
}

export async function loadPainting() {
  await library.migrate()
  let id = 0
  try { id = Number(sessionStorage.getItem(tabKey)) } catch {}
  return (id && await library.read(id)) || library.read()
}

// A stalled tile snapshot must never delay the next stroke log.
function snapshot(studio: Studio, log: string) {
  snapshots = snapshots.then(async () => {
    const doc = documentFor(studio)
    if (lowSpace || halted || !doc.card || doc.cached === log || doc.durable !== log) return
    if (await cache(studio, log, doc.card.id)) doc.cached = log
  }).catch(() => {})
}
export function flushing() {
  return bounded(snapshots, 2500).catch(() => {})
}

function preview(studio: Studio) {
  try {
    const { width, height } = studio.spec
    const scale = 240 / Math.max(width, height)
    return studio.composite(canvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))))
      .toDataURL('image/jpeg', 0.78)
  } catch {
    return undefined
  }
}

export function halt() {
  halted = true
}

// Serialize writes per painting, including the revision check. Capture
// the log before returning to the event loop (pagehide, switch, quit).
export function saveLocal(studio: Studio, tiles = true, leaving = false): Promise<boolean> {
  if (halted) return Promise.resolve(false)
  const doc = documentFor(studio)
  let log: string
  try { log = serializeProject(studio.project) } catch { return Promise.resolve(false) }
  const name = studio.spec.name
  const sourceName = importedFrom(studio)
  const now = performance.now()
  const image = !lowSpace && (leaving || now - doc.lastPreview >= 6000) && (doc.durable !== log || doc.stalePreview || !doc.card?.preview)
    ? preview(studio) : undefined
  if (image) doc.lastPreview = now
  doc.tail = doc.tail.then(async () => {
    if (halted) return false
    if (doc.durable !== log) {
      try {
        doc.card = await library.write(doc.card, { name, log, preview: image, sourceName })
      } catch (error) {
        if (lowSpace || !(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error
        // Reclaim only the optional tile cache. Retry without a thumbnail
        // and keep the space available for the rest of this session.
        lowSpace = true
        await bounded(discardCache(), 2000).catch(() => {})
        if (halted) return false
        doc.card = await library.write(doc.card, { name, log, sourceName })
      }
      doc.durable = log
      doc.stalePreview = !image || doc.card.preview !== image
      if (studio === active) remember(doc.card.id)
    } else if (leaving && image && doc.card) {
      const card = doc.card
      await library.updatePreview(card, image).then(() => {
        card.preview = image
        doc.stalePreview = false
      }).catch(() => {}) // A missing thumbnail doesn't invalidate a saved log.
    }
    if (tiles) snapshot(studio, log)
    return true
  }).catch(() => {
    doc.lastPreview = -Infinity
    return false
  })
  return doc.tail
}

export async function openLocal(saved?: Painting, options: RestoreOptions = {}) {
  if (!saved) {
    await loadSample()
    return new Studio(starter)
  }
  const { log, card } = saved
  const project: Project = JSON.parse(log)
  validate(project)
  if (project.spec.sample) await loadSample()
  options.signal?.throwIfAborted()
  const cached = await resume(project, card.id, options.signal).catch(() => undefined)
  options.signal?.throwIfAborted()
  const studio = cached
    ? await rebuild(cached.studio, project, cached.tail, options)
    : await rebuild(new Studio(project.spec), project, { extra: [], entries: project.log }, options)
  options.signal?.throwIfAborted()
  const doc = documentFor(studio)
  doc.card = card
  doc.durable = serializeProject(studio.project)
  if (!cached || cached.refresh) snapshot(studio, doc.durable)
  else doc.cached = doc.durable
  return studio
}

async function dataURL(blob: Blob, signal?: AbortSignal) {
  const reader = new FileReader()
  await new Promise<void>((resolve, reject) => {
    const cancel = () => reader.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    reader.onloadend = () => signal?.removeEventListener('abort', cancel)
    reader.onabort = () => reject(signal?.reason)
    reader.onerror = () => reject(reader.error)
    reader.onload = () => resolve()
    reader.readAsDataURL(blob)
  })
  signal?.throwIfAborted()
  return reader.result
}

export async function download(blob: Blob, name: string, signal?: AbortSignal, original?: string) {
  const native = window.webkit?.messageHandlers?.save
  if (native) {
    native.postMessage({ name, data: await dataURL(blob, signal), original: original ?? '' })
    return
  }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}

export function supportsSharing(format: 'png' | 'jpg') {
  if (window.webkit?.messageHandlers?.share) return true
  try {
    const type = format === 'jpg' ? 'image/jpeg' : 'image/png'
    const image = new File(['x'], 'painting.' + format, { type })
    return !!navigator.share && !!navigator.canShare?.({ files: [image] })
  } catch { return false }
}

// A large export can outlive the web browser's permission to open a share
// sheet from the original tap. Keep the file so another tap can share it.
export async function shareImage(file: File): Promise<'done' | 'tap' | 'download'> {
  const native = window.webkit?.messageHandlers?.share
  if (native) {
    native.postMessage({ name: file.name, data: await dataURL(file) })
    return 'done'
  }
  try {
    const payload = { files: [file] }
    if (!navigator.canShare?.(payload)) return 'download'
    if (navigator.userActivation?.isActive === false) return 'tap'
    await navigator.share(payload)
    return 'done'
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return 'done'
    if (error instanceof DOMException && error.name === 'NotAllowedError') return 'tap'
    return 'download'
  }
}
declare global {
  interface Window {
    dripSample?: string
    dripImporting?: boolean
    dripCheckResume?: boolean
    dripResumeTest?: Promise<string>
    dripFlush?: () => Promise<boolean>
    dripPressure?: [number, number, number, number]
    dripForce?: number | null
    dripPreciseScroll?: boolean
    webkit?: { messageHandlers?: Partial<Record<'save' | 'importsReady' | 'share', { postMessage: (body: unknown) => void }>> }
  }
}

// Replace the optional PNG pHYs chunk with 300 dpi (in pixels per meter).
export async function printPNG(c: HTMLCanvasElement) {
  const blob = await new Promise<Blob>((ok, fail) =>
    c.toBlob((b) => (b ? ok(b) : fail(Error('PNG encoding failed')))),
  )
  const raw = new Uint8Array(await blob.arrayBuffer())
  const chunk = new Uint8Array(21)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, 9)
  chunk.set([112, 72, 89, 115], 4)
  view.setUint32(8, 11811)
  view.setUint32(12, 11811)
  chunk[16] = 1
  let crc = 0xffffffff
  for (const v of chunk.slice(4, 17)) {
    crc ^= v
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  view.setUint32(17, ~crc)
  const bytes = new DataView(raw.buffer)
  const chunks: BlobPart[] = [raw.slice(0, 33), chunk]
  for (let i = 33; i < raw.length;) {
    const end = i + bytes.getUint32(i) + 12
    if (bytes.getUint32(i + 4) !== 0x70485973) chunks.push(raw.slice(i, end))
    i = end
  }
  return new Blob(chunks, { type: 'image/png' })
}

// Exercise the native persistent store without starting the painting clock
// or writing the autosave. Only the reconstructible tile cache is refreshed.
export async function checkResume() {
  const saved = await loadPainting()
  if (!saved) throw Error('No autosave found')
  const start = performance.now()
  const studio = await openLocal(saved)
  studio.render()
  const elapsed = Math.round(performance.now() - start)
  await snapshots
  if ((await loadPainting())?.log !== saved.log) throw Error('Autosave changed during check')
  const doc = documentFor(studio)
  if (doc.cached !== doc.durable) throw Error('Snapshot was not committed')
  return 'Canvas ready in ' + elapsed + ' ms. Snapshot committed. Autosave unchanged.'
}
