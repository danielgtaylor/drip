import { engine, blockBytes, floats, finishes, cellPtr, oilPtr, dampPtr } from '../kernel.ts'
import { N } from '../paint.ts'

// Never retain views of the Wasm heap across calls. A CPU brush or fluid
// step may have grown it since the last WebGPU packet.
const mapped = engine.mappedTile(), lower = engine.lowerTile() / 4
const plane = (at, length) => floats.subarray(at, at + length)

export function packPaste(tile, original, out, offset) {
  floats.set(tile.data, cellPtr)
  floats.set(tile.oil, oilPtr)
  if (tile.ground) floats.set(tile.ground, lower)
  if (tile.body) finishes.set(tile.body)
  if (original) floats.set(original, dampPtr)
  engine.encodePaste(+!!tile.ground, +!!tile.body, +!!original)
  out.set(plane(mapped / 4, N * 12), offset)
}
export function decodePaste(bytes, start) {
  blockBytes.set(bytes.subarray(start, start + N * 48), mapped)
  return engine.decodePaste()
}
export function returnPaste(t, flags, originals, key) {
  t.data.set(plane(cellPtr, N * 8))
  t.oil.set(plane(oilPtr, N * 4))
  t.body.set(finishes)
  if ((flags & 2) || t.ground) {
    t.ground ??= new Float32Array(N * 6)
    t.ground.set(plane(lower, N * 6))
  }
  if (originals) {
    const marker = plane(dampPtr, N), old = originals.get(key)
    if (!old) originals.set(key, marker.slice())
    else for (let q = 0; q < N; q++) old[q] ||= marker[q]
  }
}
export function preserveFilm(tile) {
  if (tile) floats.set(tile.data, cellPtr)
  else floats.fill(0, cellPtr, cellPtr + N * 8)
}
export function decodeFilm(bytes, start) {
  blockBytes.set(bytes.subarray(start, start + N * 24), mapped)
  return engine.decodeFilm()
}
export function returnFilm(tile) {
  tile.data.set(plane(cellPtr, N * 8))
}
// A full readback after flow also visits dry pigment outside the wash.
// Compare the decoded bits before invalidating its cached pixels and undo.
export function sameFilm(tile) {
  const before = new Uint32Array(tile.data.buffer, tile.data.byteOffset, N * 8)
  const after = new Uint32Array(floats.buffer, cellPtr * 4, N * 8)
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) return false
  return true
}
