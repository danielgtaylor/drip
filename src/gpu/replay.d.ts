import type { RestoreOptions } from '../recovery.ts'

export type Movie = {
  canvas: HTMLCanvasElement
  advance: (delay: number, done: number, strokes: number, present: () => void) => void | Promise<void>
}
export function accelerate(
  ...params: [...Parameters<NonNullable<RestoreOptions['accelerate']>>, movie?: Movie]
): Promise<boolean>
