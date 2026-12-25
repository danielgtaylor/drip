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
  let timeout: number | undefined
  let stopRefresh: (() => void) | undefined
  let stopped = false
  let state: OfflineState = 'preparing'
  function update() {
    if (stopped) return
    report(registration?.active && registration.waiting ? 'update' : state)
  }
  function finish(ready: boolean) {
    clearTimeout(timeout)
    channel?.port1.close()
    state = ready ? 'ready' : 'unavailable'
    update()
  }
  function changed() {
    if (installing?.state === 'redundant' && !registration?.active) finish(false)
    else update()
  }
  function watch() {
    installing?.removeEventListener('statechange', changed)
    installing = registration?.installing ?? null
    installing?.addEventListener('statechange', changed)
    update()
  }
  async function start() {
    if (!window.isSecureContext || !navigator.serviceWorker) return finish(false)
    update()
    registration = await navigator.serviceWorker.register(url, { updateViaCache: 'none' })
    if (stopped) return
    registration.addEventListener('updatefound', watch)
    stopRefresh = refreshWhenVisible(registration)
    watch()
    // The first install may take minutes on a slow connection. Keep preparing
    // until it activates or fails.
    const ready = await navigator.serviceWorker.ready
    if (stopped) return
    if (!ready.active || ready.scope !== registration.scope) return finish(false)
    channel = new MessageChannel()
    channel.port1.onmessage = e => finish(e.data === true)
    // The worker may still be repairing its cache. Leave the port open so a late
    // answer can correct the status.
    timeout = window.setTimeout(() => {
      state = 'unavailable'
      update()
    }, 30000)
    ready.active.postMessage('check-offline', [channel.port2])
  }
  start().catch(() => finish(false))
  return () => {
    stopped = true
    clearTimeout(timeout)
    channel?.port1.close()
    stopRefresh?.()
    installing?.removeEventListener('statechange', changed)
    registration?.removeEventListener('updatefound', watch)
  }
}
