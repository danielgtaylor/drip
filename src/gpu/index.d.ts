import type { Studio, Sheet, Command } from '../studio.ts'
import type { Layer } from '../paint.ts'
import type { Point } from '../materials.ts'
import type { RestoreOptions } from '../recovery.ts'

export interface Film {
  layer: Layer
  bytes: number
  dispose(): void
}
export interface Live {
  act(command: Command, touch?: boolean): void
  draw(p: Point): void
  finish(): void
  rinse(): void
  cancelTouch(): void
  undo(options?: RestoreOptions): void | Promise<void>
  redo(options?: RestoreOptions): void | Promise<void>
  advance(deadline: number): boolean
  showWater(value: boolean): void
  isWet(layer: Layer): boolean | undefined
  clock(layer: Layer): number | undefined
  zoom(art: HTMLElement, canvas: HTMLCanvasElement): { request(): void; close(): void }
  render(): void
  display(sheet: Sheet, refresh?: boolean): HTMLCanvasElement | undefined
  ready(): Promise<void>
  material(p: Point): Promise<ReturnType<Studio['material']>>
  sync(release?: boolean): Promise<void>
  readonly overlay?: HTMLCanvasElement
  readonly dirty: boolean
  readonly blocked: boolean
  readonly unsynced: boolean
  readonly recovering?: number
}
export function attach(studio: Studio, refresh: () => void): () => void
export function warm(): void
