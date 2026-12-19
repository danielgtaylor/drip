import type { Studio, Sheet } from '../studio.ts'
import type { PrintPaper } from '../printPaper.ts'
export function printer(
  studio: Studio,
  sheets: Sheet[],
  scale: number,
  rows: number,
  stock: PrintPaper,
): Promise<
  | {
      close(): void
      render(sheet: Sheet, y: number, height: number): Promise<ImageData | undefined>
    }
  | undefined
>
