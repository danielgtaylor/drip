import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fibers, noise, paperPixels, pasteRelief, pools, SIDE } from '../src/materials.ts'
import { wells } from '../src/kernel.ts'

const digest = (map: Float32Array) =>
  createHash('sha256').update(new Uint8Array(map.buffer, map.byteOffset, map.byteLength)).digest('hex').slice(0, 16)

// Saved strokes replay over these maps, so a faster way to build them
// must give the same bits.
test('the paper maps keep their exact values', () => {
  assert.deepEqual([noise, pools, fibers, pasteRelief(), wells].map(digest), [
    '8940f000a16d9165', '5ab46b432c5a0600', 'b4d1bc4e68bb5084', '898f79675fc275dc', '64573e4f310eaf26',
  ])
})

test('a small paper sample is the corner of the full sheet', () => {
  const full = paperPixels('rough'), corner = paperPixels('rough', 68)
  assert.equal(corner.length, 68 * 68 * 4)
  for (let y = 0; y < 68; y++)
    assert.deepEqual(corner.subarray(y * 68 * 4, (y + 1) * 68 * 4), full.subarray(y * SIDE * 4, (y * SIDE + 68) * 4))
})
