import { useEffect, useRef, useState } from 'preact/hooks'
import { Download, Play, Pause, RotateCcw, X } from 'lucide'
import { Btn } from './controls.tsx'
import type { Studio } from './studio.ts'
import { playTimelapse, defaultRate, starting } from './timelapse.ts'
import { longVideo, timelapseLength } from './video.ts'

export function Timelapse({ studio }: { studio: Studio }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [control, setControl] = useState({ speed: defaultRate, paused: false })
  const rate = useRef(defaultRate)
  rate.current = control.paused ? 0 : control.speed
  const [job, start] = useState({ record: false })
  const [progress, update] = useState(starting)
  const [error, setError] = useState('')
  const abort = useRef<AbortController>()
  const [count] = useState(() => studio.count)
  const [length] = useState(() => timelapseLength(studio.log))
  const canRecord = typeof MediaRecorder !== 'undefined' && 'captureStream' in HTMLCanvasElement.prototype
  const long = canRecord && longVideo(length, control.speed)
  const { phase, strokes, fraction } = progress
  const done = phase === 'complete'
  const recording = job.record && !done
  function begin(record: boolean) {
    abort.current?.abort()
    setControl({ ...control, paused: false })
    setError('')
    update(starting)
    start({ record })
  }
  function stop(message: string) {
    abort.current?.abort()
    setError(message)
    update((p) => ({ ...p, phase: 'complete' }))
  }
  useEffect(() => {
    if (!count) return
    const controller = new AbortController()
    abort.current = controller
    playTimelapse(studio, canvas.current!, job.record, () => rate.current, controller.signal, update).catch(
      (e) => {
        if (controller.signal.aborted) return
        console.warn('Timelapse', e)
        stop(
          job.record
            ? 'Could not save the video. Try again or use a different browser.'
            : 'Could not play this timelapse.',
        )
      },
    )
    return () => controller.abort()
  }, [studio, job])
  if (!count)
    return (
      <div class="empty-replay">
        <span class="record-dot" /> Recording is on
        <p>
          Paint a stroke to start your timelapse. Each stroke is saved with its pressure, color, and brush
          settings.
        </p>
      </div>
    )
  function status() {
    if (error) return 'Stopped'
    if (done) return job.record ? 'Video ready' : 'Preview complete'
    if (phase === 'finishing') return 'Finishing video…'
    if (phase === 'preparing') return 'Preparing…'
    if (recording) return 'Rendering video'
    return control.paused ? 'Paused' : 'Preview'
  }
  const value = phase === 'playing' ? Math.min(0.99, fraction) : fraction
  return (
    <>
      <div class="replay-screen">
        <canvas width={studio.spec.width} height={studio.spec.height} ref={canvas} />
      </div>
      <div class="replay-info">
        <span role="status">{status()}</span>
        <span>
          {strokes} / {count} {count === 1 ? 'stroke' : 'strokes'}
        </span>
        <strong>{Math.floor(value * 100)}%</strong>
      </div>
      <progress
        class="replay-progress"
        aria-label={recording ? 'Video render progress' : 'Timelapse progress'}
        value={value}
        max={1}
      />
      <div class="playbar">
        <Btn
          label={done ? 'Replay' : control.paused ? 'Play' : 'Pause'}
          icon={done ? RotateCcw : control.paused ? Play : Pause}
          disabled={recording}
          onClick={() => (done ? begin(false) : setControl({ ...control, paused: !control.paused }))}
        />
        <select
          aria-label="Playback speed"
          value={control.speed}
          disabled={recording}
          onChange={(e) => setControl({ ...control, speed: +e.currentTarget.value })}
        >
          {[1, 2, 4, 8, 16].map((n) => (
            <option value={n}>{n}×</option>
          ))}
        </select>
        {canRecord && (
          <Btn
            label={recording ? 'Cancel export' : 'Save video'}
            icon={recording ? X : Download}
            onClick={() => (recording ? stop('Export canceled.') : begin(true))}
          >
            {recording ? 'Cancel' : 'Save video'}
          </Btn>
        )}
      </div>
      {long && <p class="hint">{long}</p>}
      {error && (
        <p role="status" class="hint">
          {error}
        </p>
      )}
    </>
  )
}
