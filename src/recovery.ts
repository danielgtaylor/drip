import type { Layer } from './paint.ts'
import type { Entry, Flow, Project, Studio } from './studio.ts'

// Only ignore a fault when every identifiable script belongs to another
// origin (e.g. a browser extension). Unknown or mixed stacks fail closed.
export function externalScriptError(page: URL, error: unknown, filename = '') {
  const stack = (error as { stack?: unknown } | null)?.stack
  const sources = filename ? [filename] : []
  if (typeof stack === 'string') {
    for (const line of stack.split('\n')) {
      // WebKit/Firefox name@URL and Chromium at name (URL) or at URL.
      // A URL in an error message alone is not a stack frame.
      const frame = line.trim().match(/^(?:[^@]*@|at (?:.* \()?)?((?:blob:)?[\w-]+:\/\/\S+?):\d+(?::\d+)?\)?$/)
      if (frame) sources.push(frame[1])
    }
  }
  return sources.length > 0 && sources.every(source => {
    if (/^(chrome|moz|safari-web|safari)-extension:\/\//.test(source)) return true
    try {
      const url = new URL(source)
      return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== page.origin
    } catch {
      return false
    }
  })
}

// Completed commands and samples are immutable. Undo can expose a previous
// tail to the clock again, which can append a flow event or extend its count.
const sealed = new WeakMap<Entry, { length: number; count?: number; flags: number; text: string }>()
const recordings = new WeakMap<Entry[], { header: string; parts: string[]; json: string }>()

export function serializeProject(project: Project) {
  const { log, ...settings } = project
  if (!log?.length) {
    recordings.delete(log)
    return JSON.stringify(project)
  }
  const header = JSON.stringify(settings)
  const previous = recordings.get(log)
  let same = previous?.header === header && log.length === previous.parts.length
  const parts = log.map((entry, i) => {
    let text: string
    if (i === log.length - 1) {
      // The current command can still receive samples and GPU flags.
      sealed.delete(entry)
      text = JSON.stringify(entry)
    } else {
      const length = entry.events.length, count = entry.events.at(-1)?.[0]
      const flags = Number(!!entry.gpu) + 2 * Number(!!entry.gpuBrush)
      const saved = sealed.get(entry)
      if (saved && saved.length === length && saved.count === count && saved.flags === flags) text = saved.text
      else {
        text = JSON.stringify(entry)
        sealed.set(entry, { length, count, flags, text })
      }
    }
    if (same && previous?.parts[i] !== text) same = false
    return text
  })
  if (same && previous) return previous.json
  const json = header.slice(0, -1) + ',"log":[' + parts.join(',') + ']}'
  recordings.set(log, { header, parts, json })
  return json
}

// A wet painting may have continued to flow after the last tile snapshot.
// Only reuse pixels if every brush sample and simulation step that produced
// them still matches. A stroke in progress is never a checkpoint.
export function remainingHistory(before: Project, after: Project): HistoryTail | undefined {
  const a = before.spec,
    b = after.spec
  if (
    before.version !== after.version ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.paper !== b.paper ||
    a.sample !== b.sample ||
    before.log.length > after.log.length
  )
    return
  const start = before.log.length
  const extra: Flow[] = []
  for (let i = 0; i < start; i++) {
    const saved = before.log[i],
      current = after.log[i]
    if (JSON.stringify(saved) === JSON.stringify(current)) continue
    if (
      i !== start - 1 ||
      saved.layer !== current.layer ||
      saved.gpu !== current.gpu ||
      saved.gpuBrush !== current.gpuBrush ||
      JSON.stringify(saved.command) !== JSON.stringify(current.command) ||
      saved.events.length > current.events.length
    )
      return
    for (let j = 0; j < saved.events.length; j++) {
      const prev = saved.events[j],
        next = current.events[j]
      if (JSON.stringify(prev) === JSON.stringify(next)) continue
      // The clock coalesces successive ticks with identical gravity
      // and water settings. A changed setting cannot reuse those ticks.
      if (
        j !== saved.events.length - 1 ||
        prev.length === 4 ||
        prev.length === 6 ||
        next.length !== prev.length ||
        prev.some((v, i) => i !== 0 && v !== next[i]) ||
        next[0] < prev[0]
      )
        return
      const delta: Flow = [...next]
      delta[0] -= prev[0]
      extra.push(delta)
    }
    for (let j = saved.events.length; j < current.events.length; j++) {
      const e = current.events[j]
      if (e.length === 4 || e.length === 6) return
      extra.push(e)
    }
  }
  return { extra, entries: after.log.slice(start) }
}

// A saved GPU sheet also carries its step count. Diagonal flow depends on
// all of it, not just on the phase kept with the layer.
export type HistoryTail = { extra: Flow[]; entries: Entry[]; clock?: { layer: Layer; tick: number } }
export type RestoreOptions = {
  states?: SavedStates
  // How much work is done where a rebuild saves a state, with its edits.
  stops?: Map<number, number>
  accelerate?: (studio: Studio, project: Project, tail: HistoryTail, options: RestoreOptions, total: number) => Promise<boolean>
  keepUndo?: number
  progress?: (fraction: number) => void
  signal?: AbortSignal
}

// The saved tiles of a painting. A rebuild starts from the nearest state
// and leaves more behind on a long way.
export type SavedStates = {
  nearest: (project: Project, keepUndo: number) => Promise<{ studio: Studio; tail: HistoryTail } | undefined>
  save: (studio: Studio, project: Project, clock?: HistoryTail['clock']) => Promise<unknown>
}

// Keep a stalled browser API from blocking startup or video export.
export async function bounded<T>(task: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Operation timed out')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
