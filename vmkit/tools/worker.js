// config and version are emitted by writeWorker. Never cache user files.
const base = self.registration.scope
const prefix = config.prefix + base + config.separator
const current = prefix + version
// Keep the page under the address people open. The browser has just loaded it
// from there, so saving it needs no second download.
const page = new URL('index.html', base).href
const urls = new Map(config.manifest.map(([file, integrity]) =>
  [file === 'index.html' ? base : new URL(file, base).href, integrity]))

let preparing
let since = 0
async function fill() {
  const cache = await caches.open(current)
  const saved = new Set((await cache.keys()).map(req => req.url))
  const missing = [...urls].filter(([url]) => !saved.has(url))
  if (!missing.length) return
  // Atomic batch. A partial deployment must not replace the working version.
  // Revalidate with the server so unchanged files need no download. Integrity
  // covers the bytes either way. Never copy from another version's cache.
  // Browsers refuse to open a page from a redirected copy, so don't save one.
  await cache.addAll(missing.map(([url, integrity]) =>
    new Request(url, { cache: 'no-cache', redirect: 'error', integrity })))
}
// Windows can ask during a slow repair. Share it instead of starting another,
// but not for long: a download can hang on Wi-Fi that never answers.
function prepare() {
  if (preparing && Date.now() - since < 60000) return preparing
  since = Date.now()
  const run = preparing = fill().finally(() => { if (preparing === run) preparing = undefined })
  return run
}
async function retire() {
  const keys = await caches.keys()
  // A newer version is filling or holding its own cache.
  if (self.registration.installing || self.registration.waiting) return
  await Promise.all(keys.filter(k => k.startsWith(prefix) && k !== current).map(k => caches.delete(k)))
}
self.addEventListener('install', event => {
  event.waitUntil(prepare().then(() => config.immediate ? self.skipWaiting() : undefined))
})
self.addEventListener('message', event => {
  const port = event.ports[0]
  if (event.data !== 'check-offline' || !port) return
  // Safari can start an updated worker without an activate event, so the page's
  // check removes old versions too.
  event.waitUntil(prepare().then(() => {
    port.postMessage(true)
    return retire()
  }, () => port.postMessage(false)))
})
self.addEventListener('activate', event => {
  event.waitUntil(retire().then(() => self.clients.claim()))
})
self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  url.search = ''
  url.hash = ''
  const key = url.href === page ? base : url.href
  if (!urls.has(key)) return
  event.respondWith(caches.match(key, { cacheName: current }).catch(() => undefined)
    .then(hit => hit || fetch(request)))
})
