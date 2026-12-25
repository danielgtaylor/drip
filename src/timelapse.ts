import { accelerate, type Movie } from './gpu/replay.js'
import { Studio, playback, replayWork } from './studio.ts'
import { download } from './files.ts'
import { bounded } from './recovery.ts'
import { videoBitRate, videoTypes } from './video.ts'

export const defaultRate = 4
export type Progress = {
  phase: 'preparing' | 'playing' | 'finishing' | 'complete'
  strokes: number
  fraction: number
}
export const starting: Progress = { phase: 'preparing', strokes: 0, fraction: 0 }

// The recording clock and preview share a single timeline. Never skip a
// brush contact to catch up, but batch several between displayed frames.
function timeline(
  canvas: HTMLCanvasElement,
  total: number,
  signal: AbortSignal,
  rate: () => number,
  report: (p: Progress) => void,
): Movie {
  let credit = 0,
    last = performance.now(),
    start = last
  let raf = 0
  const next = () =>
    new Promise<number>((resolve, reject) => {
      const cancel = () => {
        cancelAnimationFrame(raf)
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      raf = requestAnimationFrame((now) => {
        signal.removeEventListener('abort', cancel)
        resolve(now)
      })
    })
  async function wait() {
    do {
      const now = await next()
      credit += Math.max(0, Math.min(100, now - last)) * rate()
      last = now
    } while (credit < 0 || !rate())
    start = performance.now()
  }
  return {
    canvas,
    advance(delay, done, strokes, present) {
      signal.throwIfAborted()
      credit -= delay
      if (rate() && credit > 0 && performance.now() - start < 12) return
      present()
      report({ phase: 'playing', strokes, fraction: done / total })
      return wait()
    },
  }
}

// An encoder can pass every check and still fail on its first frames. Try
// again then records WebM.
let mp4Failed = false
function startRecorder(stream: MediaStream, { width, height }: HTMLCanvasElement, save: (e: BlobEvent) => void) {
  let failure: unknown
  for (const mimeType of videoTypes(width, height, type => MediaRecorder.isTypeSupported(type), !mp4Failed)) {
    try {
      const recorder = new MediaRecorder(stream, { ...(mimeType && { mimeType }), videoBitsPerSecond: videoBitRate })
      recorder.ondataavailable = save
      recorder.start()
      return recorder
    } catch (error) {
      failure = error
    }
  }
  throw failure
}

function capture(canvas: HTMLCanvasElement, signal: AbortSignal) {
  const stream = canvas.captureStream(30)
  const frames: Blob[] = []
  let recorder: MediaRecorder
  const close = () => {
    if (recorder?.state === 'recording') recorder.stop()
    stream.getTracks().forEach((t) => t.stop())
  }
  try {
    recorder = startRecorder(stream, canvas, (e) => {
      if (e.data.size && !signal.aborted) frames.push(e.data)
    })
  } catch (e) {
    close()
    throw e
  }
  let failure = false
  const failed = () => {
    failure = true
    if (recorder.mimeType.includes('mp4')) mp4Failed = true
  }
  recorder.onerror = failed
  return {
    close,
    get failed() {
      return failure || recorder.state === 'inactive'
    },
    async finish() {
      // Hold the final pose long enough for the system encoder to capture it.
      await new Promise((resolve) => setTimeout(resolve, 300))
      signal.throwIfAborted()
      if (recorder.state !== 'recording') throw Error('Recording stopped')
      const stopped = new Promise<void>((resolve, reject) => {
        recorder.onstop = () => resolve()
        recorder.onerror = () => {
          failed()
          reject(Error('Video encoding failed'))
        }
        recorder.stop()
      })
      await bounded(stopped, 30_000)
      if (failure || !frames.length) throw Error('Empty recording')
      return new Blob(frames, { type: recorder.mimeType || frames[0].type })
    },
  }
}

export async function playTimelapse(
  source: Studio,
  canvas: HTMLCanvasElement,
  record: boolean,
  rate: () => number,
  signal: AbortSignal,
  report: (p: Progress) => void,
) {
  // Retire the live GPU page before allocating one for the same painting.
  await source.live?.sync(true)
  signal.throwIfAborted()
  const project = source.project
  const { log, spec, light } = project
  const total = replayWork(log)
  const player = new Studio(spec)
  player.light = light
  const present = () => player.composite(canvas, undefined, true)
  present()
  const video = record ? capture(canvas, signal) : undefined
  try {
    const movie = timeline(canvas, total, signal, rate, (p) => {
      if (video?.failed) throw Error('Video capture stopped')
      report(p)
    })
    const gpu = await accelerate(player, project, { entries: log, extra: [] }, { signal }, total, movie)
    if (!gpu) {
      let done = 0,
        strokes = 0
      for (const entry of log) {
        if (entry.command.kind === 'stroke') strokes++
        for (const delay of playback(player, [entry])) {
          const pause = movie.advance(delay, ++done, strokes, present)
          if (pause) await pause
        }
      }
      present()
    }
    signal.throwIfAborted()
    const end = { strokes: source.count, fraction: 1 }
    if (video) {
      report({ ...end, phase: 'finishing' })
      const blob = await video.finish()
      signal.throwIfAborted()
      await download(blob, spec.name + (blob.type.includes('mp4') ? '.mp4' : '.webm'), signal)
    }
    if (!signal.aborted) report({ ...end, phase: 'complete' })
  } finally {
    video?.close()
  }
}
