import type { Entry, Flow, Project, Studio } from './studio.ts'

// A wet painting may have continued to flow after the last tile snapshot.
// Only reuse pixels if every brush sample and simulation step that produced
// them still matches. A stroke in progress is never a checkpoint.
export function remainingHistory(before: Project, after: Project) {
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

export type HistoryTail = { extra: Flow[]; entries: Entry[] }
export type RestoreOptions = {
  accelerate?: (studio: Studio, project: Project, tail: HistoryTail, options: RestoreOptions, total: number) => Promise<boolean>
  progress?: (fraction: number) => void
  signal?: AbortSignal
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
