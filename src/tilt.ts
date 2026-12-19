import { clamp, type Vec } from './materials.ts'

// Project files and the fluid solver use a linear fraction of a quarter turn.
// Only the controls use a cubic scale, allocating half the travel to 0–11.25°.
export function tiltDegrees(v: Vec) {
  return Math.round(clamp(Math.hypot(v.x, v.y)) * 900) / 10
}

export function withTilt(direction: Vec, degrees: number): Vec {
  const d = Math.hypot(direction.x, direction.y)
  const radius = clamp(degrees / 90)
  if (!d) return { x: 0, y: radius }
  return { x: direction.x / d * radius, y: direction.y / d * radius }
}

export function tiltFromHandle(x: number, y: number) {
  return withTilt({ x, y }, Math.round(clamp(Math.hypot(x, y)) ** 3 * 900) / 10)
}

export function tiltHandle(v: Vec) {
  const d = Math.hypot(v.x, v.y)
  const scale = d ? Math.cbrt(clamp(d)) / d : 0
  return { x: v.x * scale, y: v.y * scale }
}
