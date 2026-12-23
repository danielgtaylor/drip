export type OfflineState = 'preparing' | 'ready' | 'update' | 'unavailable'

// Registration alone cannot confirm that the cache survived storage eviction.
export function watchOffline(url: string, report: (state: OfflineState) => void) {
  let registration: ServiceWorkerRegistration | undefined
  let installing: ServiceWorker | null = null
  let channel: MessageChannel | undefined
  let timeout: number | undefined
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
    timeout = window.setTimeout(() => finish(false), 30000)
    registration = await navigator.serviceWorker.register(url, { updateViaCache: 'none' })
    if (stopped) return
    registration.addEventListener('updatefound', watch)
    watch()
    const ready = await navigator.serviceWorker.ready
    if (stopped) return
    if (!ready.active || ready.scope !== registration.scope) return finish(false)
    channel = new MessageChannel()
    channel.port1.onmessage = e => finish(e.data === true)
    ready.active.postMessage('check-offline', [channel.port2])
  }
  start().catch(() => finish(false))
  return () => {
    stopped = true
    clearTimeout(timeout)
    channel?.port1.close()
    installing?.removeEventListener('statechange', changed)
    registration?.removeEventListener('updatefound', watch)
  }
}
