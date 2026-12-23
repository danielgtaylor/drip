import { useEffect, useState } from 'preact/hooks'
import { watchOffline } from '../vmkit/web/offline.ts'

const labels = {
  unavailable: 'Offline setup unavailable',
  preparing: 'Preparing offline access…',
  update: 'Update ready · Reopen Drip',
  ready: 'Ready offline',
}

export function useOfflineStatus() {
  const [label, setLabel] = useState('')
  useEffect(() => {
    if (!import.meta.env.PROD || location.protocol === 'file:') return
    return watchOffline('./sw.js', state => setLabel(labels[state]))
  }, [])
  return label
}
