// Native hosts choose their own payload and cancellation protocol.
export type SaveBridge = (file: Blob, name: string) => Promise<boolean | void>

export async function saveFile(file: Blob, name: string, native?: SaveBridge, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (native) {
    if (await native(file, name) === false) throw new DOMException('Save cancelled', 'AbortError')
    return
  }
  const link = document.createElement('a')
  const url = URL.createObjectURL(file)
  try {
    link.href = url
    link.download = name
    document.body.append(link)
    link.click()
  } finally {
    link.remove()
    // Allow WebKit and large downloads time to consume the object URL.
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  }
}

export function dataURL(file: Blob, signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    signal?.throwIfAborted()
    const reader = new FileReader()
    const cancel = () => reader.abort()
    reader.onloadend = () => signal?.removeEventListener('abort', cancel)
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.onabort = () => reject(signal?.reason ?? new DOMException('Cancelled', 'AbortError'))
    reader.readAsDataURL(file)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

// Large exports can outlive transient activation. A caller with a prepared
// file can offer a second tap. Cancellation is never a download request.
export async function shareFile(file: File): Promise<'done' | 'cancelled' | 'tap' | 'download'> {
  try {
    const payload = { files: [file] }
    if (!navigator.share || !navigator.canShare?.(payload)) return 'download'
    if (navigator.userActivation?.isActive === false) return 'tap'
    await navigator.share(payload)
    return 'done'
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') return 'cancelled'
    if (e instanceof Error && e.name === 'NotAllowedError') return 'tap'
    return 'download'
  }
}
