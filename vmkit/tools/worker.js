// config and version are emitted by writeWorker. Never cache user files.
const base = self.registration.scope
const prefix = config.prefix + base + config.separator
const current = prefix + version
const urls = new Map(config.manifest.map(([file, integrity]) => [new URL(file, base).href, integrity]))

async function prepare() {
  const cache = await caches.open(current)
  const saved = new Set((await cache.keys()).map(req => req.url))
  const missing = [...urls].filter(([url]) => !saved.has(url))
  if (!missing.length) return
  // Atomic batch. A partial deployment must not replace the working version.
  // Revalidate with the server so unchanged files need no download. Integrity
  // covers the bytes either way. Never copy from another version's cache.
  await cache.addAll(missing.map(([url, integrity]) => new Request(url, { cache: 'no-cache', integrity })))
}
self.addEventListener('install', event => {
  event.waitUntil(prepare().then(() => config.immediate ? self.skipWaiting() : undefined))
})
self.addEventListener('message', event => {
  const port = event.ports[0]
  if (event.data !== 'check-offline' || !port) return
  event.waitUntil(prepare().then(() => port.postMessage(true), () => port.postMessage(false)))
})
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
  if (!urls.has(key)) return
  event.respondWith(caches.match(key, { cacheName: current }).catch(() => undefined)
    .then(hit => hit || fetch(request)))
})
