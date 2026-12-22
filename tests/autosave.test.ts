import test from 'node:test'
import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { Library, library } from '../src/library.ts'
import { activate, currentCard, halt, importedFrom, loadPainting, saveLocal } from '../src/files.ts'
import { copyNameError, fileKey, suggestedCopy } from '../src/filenames.ts'
import type { Studio } from '../src/studio.ts'

function storage() {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    key: (i: number) => [...values.keys()][i],
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  }
}
Object.assign(globalThis, { localStorage: storage(), sessionStorage: storage() })
const draft = (name: string) => ({ name, log: JSON.stringify({ spec: { name } }) })
const painting = (name: string) => {
  const project = JSON.parse(draft(name).log)
  return { project, spec: project.spec } as Studio
}

test('project copies avoid the imported filename and repeated downloads', () => {
  const used = new Set([fileKey('Café copy 2.drip')])
  const source = 'Cafe\u0301 COPY.drip'
  assert.equal(suggestedCopy('Café', source, used), 'Café copy 3')
  for (const name of ['Café copy', 'café COPY.DRIP', 'café copy 2', '  ', '.drip', 'a/b', 'a:b'])
    assert.ok(copyNameError(name, source, used), name)
  assert.equal(copyNameError('Second wash', source, used), undefined)
})

test('the gallery remembers an import basename outside the portable recording', async () => {
  const s = painting('Snow')
  importedFrom(s, 'folder/original.drip')
  assert.equal(await saveLocal(s, false), true)
  s.spec.name = 'Mountains'
  assert.equal(await saveLocal(s, false), true)
  const copy = await library.read(currentCard(s)!.id)
  assert.equal(copy?.card.sourceName, 'original.drip')
  assert.equal(copy?.log, draft('Mountains').log)
})

test('simultaneous imports keep old recovery, small and overflow saves exactly once', async () => {
  const small = draft('Earlier').log
  localStorage.setItem('drip.recovery.1', draft('Recovered').log)
  localStorage.setItem('drip.recovery.2', small)
  localStorage.setItem('drip.painting.v1', small)
  localStorage.setItem('drip.painting.overflow', '1')
  await new Promise<void>((ok, fail) => {
    const req = indexedDB.open('drip-autosave-1', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('autosave')
    req.onsuccess = () => {
      const tx = req.result.transaction('autosave', 'readwrite')
      tx.objectStore('autosave').put(draft('Latest'), 'painting')
      tx.oncomplete = () => { req.result.close(); ok() }
      tx.onabort = () => fail(tx.error)
    }
  })
  const a = new Library('migration'), b = new Library('migration')
  await Promise.all([a.migrate(), b.migrate()])
  assert.deepEqual((await a.list()).map(c => c.name), ['Latest', 'Earlier', 'Recovered'])
  assert.equal((await b.read())?.log, draft('Latest').log)
  assert.equal(localStorage.getItem('drip.painting.v1'), small)
  const mine = await b.write(undefined, draft('Next'))
  await a.migrate()
  assert.equal((await a.read())?.card.id, mine.id)
})

test('two tabs editing the same painting keep both versions and continue independently', async () => {
  const a = new Library('fork'), b = new Library('fork')
  const original = await a.write(undefined, draft('Lake'))
  const [red, blue] = await Promise.all([a.write(original, draft('Red')), b.write(original, draft('Blue'))])
  assert.notEqual(red.id, blue.id)
  assert.equal([red, blue].filter(c => c.copy).length, 1)
  await Promise.all([a.write(red, draft('Vermilion')), b.write(blue, draft('Ultramarine'))])
  assert.equal((await b.read(red.id))?.log, draft('Vermilion').log)
  assert.equal((await a.read(blue.id))?.log, draft('Ultramarine').log)
  assert.equal((await a.list()).length, 2)
})

test('a repeated save does not make a second copy, stale deletes cannot erase edits', async () => {
  const db = new Library('delete')
  const base = await db.write(undefined, draft('Sky'))
  const cloud = await db.write(base, draft('Cloud'))
  assert.equal((await db.write(base, draft('Cloud'))).id, cloud.id)
  await db.updatePreview(base, 'old thumbnail')
  assert.equal((await db.read())?.card.preview, undefined)
  await db.updatePreview(cloud, 'new thumbnail')
  assert.equal((await db.read())?.card.preview, 'new thumbnail')
  await assert.rejects(db.remove(base), /changed/)
  assert.equal((await db.read())?.log, draft('Cloud').log)
  await db.remove(cloud)
  assert.equal(await db.read(), undefined)
  const rain = await db.write(cloud, draft('Rain'))
  assert.notEqual(rain.id, cloud.id)
})

test('gallery reads only metadata, including with a log larger than Web Storage', async () => {
  const db = new Library('big')
  const big = { ...draft('星'), log: '星'.repeat(6_700_000), preview: 'thumbnail' }
  const large = await db.write(undefined, big)
  const other = await db.write(undefined, draft('Moon'))
  const cards = await db.list()
  assert.equal(cards.length, 2)
  assert.equal(cards[1].preview, 'thumbnail')
  assert.equal('log' in cards[1], false)
  await db.remove(other)
  assert.equal((await db.read())?.card.id, large.id)
  assert.equal((await db.read())?.log, big.log)
})

test('a failed log write rolls back the card and latest painting together', async () => {
  const db = new Library('abort')
  const old = await db.write(undefined, draft('Before'))
  const invalid = { name: 'After', log: (() => {}) as unknown as string }
  await assert.rejects(db.write(old, invalid))
  assert.deepEqual(await db.list(), [old])
  assert.equal((await db.read())?.log, draft('Before').log)
})

test('rapid writes commit in order and reload prefers the tab’s own painting', async () => {
  await library.migrate()
  const mine = painting('One')
  activate(mine)
  const first = saveLocal(mine, false)
  mine.project.spec.name = 'Two'
  const second = saveLocal(mine, false)
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  const card = currentCard(mine)!
  assert.equal(card.revision, 2)
  await library.write(undefined, draft('Elsewhere'))
  assert.equal((await loadPainting())?.card.id, card.id)
  assert.equal((await loadPainting())?.log, draft('Two').log)
  activate(painting('Blank'))
  assert.equal((await loadPainting())?.log, draft('Elsewhere').log)
})

test('a quota failure retries the project before reporting failure', async () => {
  const mine = painting('Snow day')
  const write = library.write
  let attempts = 0
  try {
    library.write = async (card, draft) => {
      if (++attempts === 1) throw new DOMException('Full', 'QuotaExceededError')
      assert.equal(draft.preview, undefined)
      return write.call(library, card, draft)
    }
    assert.equal(await saveLocal(mine, false), true)
    assert.equal(attempts, 2)
    assert.equal((await library.read(currentCard(mine)!.id))?.log, draft('Snow day').log)
  } finally {
    library.write = write
  }
})

test('a full store reports failure, keeps the previous painting and can retry', async () => {
  const mine = painting('Pines')
  assert.equal(await saveLocal(mine, false), true)
  const old = currentCard(mine)!
  mine.project.spec.name = 'Snow'
  const write = library.write
  try {
    library.write = async () => { throw new DOMException('Full', 'QuotaExceededError') }
    assert.equal(await saveLocal(mine, false), false)
    assert.equal((await library.read(old.id))?.log, draft('Pines').log)
  } finally {
    library.write = write
  }
  assert.equal(await saveLocal(mine, false), true)
  assert.equal((await library.read(old.id))?.log, draft('Snow').log)
})

test('a fatal error stops pending and future autosaves', async () => {
  const before = await library.read()
  const next = saveLocal(painting('Pending'), false)
  halt()
  assert.equal(await next, false)
  assert.equal(await saveLocal(painting('After'), false), false)
  assert.deepEqual(await library.read(), before)
})
