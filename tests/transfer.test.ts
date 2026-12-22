import test from 'node:test'
import assert from 'node:assert/strict'
import { engine, cellPtr, floats, oilPtr, finishes, dampPtr } from '../src/kernel.ts'
import { N, Tile } from '../src/paint.ts'
import { sameFilm } from '../src/gpu/transfer.js'

test('a readback can reuse identical dry tiles but detects even the last changed cell', () => {
  const tile = new Tile(0, 0)
  floats.set(tile.data, cellPtr)
  assert.equal(sameFilm(tile), true)
  floats[cellPtr + tile.data.length - 1] = 0.00001
  assert.equal(sameFilm(tile), false)
})

test('GPU tile conversion preserves four half channels including subnormal deposits', () => {
  const packed = new Uint32Array(engine.memory.buffer, engine.mappedTile(), N * 6)
  packed.fill(0)
  for (const q of [0, 63, 64, 2017, N-1]) {
    packed[q*6+2] = 0x3c000001
    packed[q*6+3] = 0xb8007bff
    packed[q*6+5] = 0x40500000
  }
  assert.equal(engine.decodeFilm(), 6)
  for (const q of [0, 63, 64, 2017, N-1]) {
    const i = cellPtr + 8*q
    assert.deepEqual([...floats.slice(i+2,i+6)], [2**-24, 1, 65504, -.5])
    assert.equal(floats[i+7],3.25)
  }
  assert.equal(floats[cellPtr+10],0)
})

test('GPU paste round trip keeps body, buried pigment, impression and original wash', () => {
  const lower = engine.lowerTile()/4
  floats.set([.25,.5,.75,1],oilPtr)
  floats.set([1.5,.75,1,2,1,127],lower)
  floats[cellPtr+7] = 4
  floats[cellPtr+1] = 2
  finishes[0] = 0x6372
  floats[dampPtr] = 2.5
  engine.encodePaste(1,1,1)
  const packed = new Uint32Array(engine.memory.buffer, engine.mappedTile(), N*12)
  assert.equal(packed[10],0x16372)
  packed[10] |= 131072
  finishes.fill(0)
  floats.fill(0,lower,lower+6)
  floats.fill(0,oilPtr,oilPtr+4)
  floats[dampPtr] = 0
  assert.equal(engine.decodePaste(),3)
  assert.equal(finishes[0],0x6372)
  assert.equal(floats[cellPtr+1],2)
  assert.equal(floats[cellPtr+7],4)
  assert.deepEqual([...floats.slice(oilPtr,oilPtr+4)],[.25,.5,.75,1])
  assert.deepEqual([...floats.slice(lower,lower+6)],[1.5,.75,1,2,1,127])
  assert.equal(floats[dampPtr],2.5)
})
