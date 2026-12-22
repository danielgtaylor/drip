// Vite supplies version and files for this exact build. Each Pages path
// owns its own cache, even when several apps share an origin.
const base = self.registration.scope
const prefix = 'drip-offline:' + base + ':'
const current = prefix + version
const urls = new Map(files.map(([file, integrity]) => [new URL(file, base).href, integrity]))

async function prepare() {
  const cache = await caches.open(current)
  const saved = new Set((await cache.keys()).map(req => req.url))
  if ([...urls.keys()].every(url => saved.has(url))) return
  // One atomic add. If any file is missing, keep the previous app working.
  await cache.addAll(
    Array.from(urls, ([url, integrity]) => new Request(url, { cache: 'reload', integrity })),
  )
}
self.addEventListener('install', event => {
  event.waitUntil(prepare())
})

// Storage can disappear while a worker remains registered. Check the
// manifest before promising offline access and repair an incomplete cache.
self.addEventListener('message', event => {
  if (event.data !== 'check-offline' || !event.ports[0]) return
  event.waitUntil(prepare().then(() => event.ports[0].postMessage(true), () => event.ports[0].postMessage(false)))
})

// Allow the old worker to finish serving open paintings. Never force a reload.
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter(k => k.startsWith(prefix) && k !== current).map(k => caches.delete(k)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  url.search = ''
  url.hash = ''
  const key = url.href === base ? new URL('index.html', base).href : url.href
  // Only serve the app files. Never put artwork, reference photos, shared
  // files or unrelated requests into the offline cache.
  if (!urls.has(key)) return
  event.respondWith(caches.match(key, { cacheName: current }).catch(() => undefined)
    .then(hit => hit || fetch(request)))
})
