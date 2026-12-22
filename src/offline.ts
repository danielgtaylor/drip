import { useEffect, useState } from 'preact/hooks'

// File-based Mac and standalone builds already include all resources.
export function useOfflineStatus() {
  const [label, setLabel] = useState('')
  useEffect(() => {
    if (!import.meta.env.PROD || location.protocol === 'file:') return
    const unavailable = () => setLabel('Offline setup unavailable')
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return unavailable()
    setLabel('Preparing offline access…')
    let registration: ServiceWorkerRegistration | undefined
    let channel: MessageChannel | undefined
    let checked = false, stopped = false
    const report = () => {
      if (stopped) return
      if (registration?.waiting && registration.active) setLabel('Update ready · Reopen Drip')
      else if (checked) setLabel('Ready offline')
      else if (!registration?.active && !registration?.installing) unavailable()
    }
    const watch = () => {
      registration?.installing?.addEventListener('statechange', report)
      report()
    }
    async function register() {
      registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      if (stopped) return
      registration.addEventListener('updatefound', watch)
      watch()
      const { active } = await navigator.serviceWorker.ready
      if (stopped || !active) return
      channel = new MessageChannel()
      channel.port1.onmessage = event => {
        checked = event.data === true
        channel?.port1.close()
        if (checked) report()
        else unavailable()
      }
      active.postMessage('check-offline', [channel.port2])
    }
    register().catch(unavailable)
    return () => {
      stopped = true
      channel?.port1.close()
      registration?.removeEventListener('updatefound', watch)
    }
  }, [])
  return label
}
