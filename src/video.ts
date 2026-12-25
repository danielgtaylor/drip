import { commandDelay, flowDelay, pointDelay, type Entry } from './studio.ts'

// Display time at 1×, in milliseconds. This follows playback() without
// painting anything.
export function timelapseLength(log: Entry[]) {
  let total = 0
  for (const { events } of log) {
    let ms = 0
    for (const e of events) {
      if (e.length === 4 || e.length === 6) {
        total += pointDelay(e[3], ms)
        ms = e[3]
      } else total += e[0] * flowDelay
    }
    total += commandDelay
  }
  return total
}

// Recording runs in real time at about a megabyte per second. The speed is
// the artist's choice, so only say what a long one will take.
export const videoBitRate = 8_000_000
export function longVideo(length: number, speed: number) {
  const seconds = length / speed / 1000
  if (seconds < 120) return
  const minutes = Math.round(seconds / 60)
  const size = Math.ceil((seconds * videoBitRate) / 8e6 / 10) * 10
  return `At ${speed}×, the video takes at least ${minutes} minutes to record and may reach ${size} MB.` +
    (speed < 16 ? ' Choose a faster speed for a shorter one.' : '')
}

// Name H.264, since a bare video/mp4 can hold a codec that few players
// open. It needs even dimensions. An empty type is the browser's own choice.
export function videoTypes(width: number, height: number, supported: (type: string) => boolean, mp4 = true) {
  const types = ['video/webm']
  if (mp4 && width % 2 === 0 && height % 2 === 0)
    types.unshift('video/mp4;codecs=avc1.640033', 'video/mp4;codecs=avc1')
  return [...types.filter(supported), '']
}
