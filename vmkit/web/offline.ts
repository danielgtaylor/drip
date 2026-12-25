export type OfflineState = 'preparing' | 'ready' | 'update' | 'unavailable'

// An installed app can be resumed for weeks without a navigation. Check when it
// becomes visible, at most once per interval. A failed check, e.g. offline,
// doesn't use up the interval. Returns a cleanup function.
export function refreshWhenVisible(
  registration: Pick<ServiceWorkerRegistration, 'update'>, interval = 3600000,
) {
  let last = -Infinity
  let checking = false
  async function check() {
    if (document.visibilityState !== 'visible' || checking) return
    const now = Date.now()
    // Check again if the clock was set back.
    if (now >= last && now - last < interval) return
    checking = true
    try {
      await registration.update()
      last = now
    } catch { /* Try again next time. The installed version keeps working. */ }
    checking = false
  }
  document.addEventListener('visibilitychange', check)
  return () => document.removeEventListener('visibilitychange', check)
}

// Registration alone cannot confirm that the cache survived storage eviction.
export function watchOffline(url: string, report: (state: OfflineState) => void) {
  let registration: ServiceWorkerRegistration | undefined
  let installing: ServiceWorker | null = null
  let channel: MessageChannel | undefined
  let stopRefresh: (() => void) | undefined
  let stopped = false
  let latest = 0
  let state: OfflineState = 'preparing'
  let reported: OfflineState | undefined
  function update() {
    if (stopped) return
    const next = registration?.active && registration.waiting ? 'update' : state
    // Another failed attempt is not news.
    if (next !== reported) report(reported = next)
  }
  function finish(ready: boolean) {
    channel?.port1.close()
    state = ready ? 'ready' : 'unavailable'
    update()
  }
  // Keep the current state until the worker answers. It may take a while to
  // repair its cache, and a worker from before this check never answers.
  function ask() {
    channel?.port1.close()
    channel = new MessageChannel()
    channel.port1.onmessage = e => finish(e.data === true)
    registration?.active?.postMessage('check-offline', [channel.port2])
  }
  function changed() {
    if (installing?.state === 'redundant' && !registration?.active) return finish(false)
    // The worker before it may not have been able to answer.
    if (installing?.state === 'activated' && state !== 'ready') ask()
    update()
  }
  function watch() {
    installing?.removeEventListener('statechange', changed)
    installing = registration?.installing ?? null
    installing?.addEventListener('statechange', changed)
    update()
  }
  async function register() {
    const workers = navigator.serviceWorker
    const registering = workers.register(url, { updateViaCache: 'none' })
    registering.catch(() => {})
    // Without a connection, registering again can fail or never settle. A worker
    // from an earlier visit still runs, so don't wait for it.
    const earlier = await workers.getRegistration()
    return earlier?.active?.scriptURL === new URL(url, document.baseURI).href ? earlier : registering
  }
  async function start(attempt: number) {
    if (!window.isSecureContext || !navigator.serviceWorker) return finish(false)
    update()
    const found = await register()
    if (stopped || attempt !== latest) return
    registration = found
    registration.addEventListener('updatefound', watch)
    stopRefresh?.()
    stopRefresh = refreshWhenVisible(registration)
    // The first install may take minutes on a slow connection. Keep preparing
    // until it activates or fails.
    if (!registration.active) state = 'preparing'
    watch()
    const ready = await navigator.serviceWorker.ready
    if (stopped || attempt !== latest) return
    if (!ready.active || ready.scope !== registration.scope) return finish(false)
    // This window's install failed, but another window has finished one.
    if (!registration.active) return begin()
    ask()
  }
  function begin() {
    const attempt = ++latest
    start(attempt).catch(() => { if (attempt === latest) finish(false) })
  }
  // The connection can drop during the first install or a repair, and a browser
  // can stop a worker before it answers. It forgets a worker that never finished
  // installing, so register that one again.
  function retry() {
    if (state === 'ready' || document.visibilityState !== 'visible') return
    if (registration?.active) ask()
    else if (state === 'unavailable') begin()
  }
  begin()
  window.addEventListener('online', retry)
  document.addEventListener('visibilitychange', retry)
  return () => {
    stopped = true
    window.removeEventListener('online', retry)
    document.removeEventListener('visibilitychange', retry)
    channel?.port1.close()
    stopRefresh?.()
    installing?.removeEventListener('statechange', changed)
    registration?.removeEventListener('updatefound', watch)
  }
}
