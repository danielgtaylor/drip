import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Stroke } from '../src/brush.ts'
import { defaultBrush, type Brush, type PaintTool } from '../src/materials.ts'
import { Layer, BOUND, M, R, W, offset } from '../src/paint.ts'

function stroke(layer: Layer, tool: PaintTool, settings: Partial<Brush>, points: number[][]) {
  const brush = new Stroke(layer, { ...defaultBrush, dirty: false, ...settings }, tool, 'rough', 22)
  for (const [x, y, pressure=1] of points) brush.to({x, y, pressure})
  brush.finish()
}
const read = (layer: Layer, x: number, y: number, k: number) => layer.at(x,y)?.data[offset(x,y) + k] ?? 0

test('the rigger has a continuous fine hair and opens out with pressure', () => {
  const layer = new Layer(144, 64)
  stroke(layer, 'paint', {shape:'rigger', size:9, water:25}, [[1,11,.08],[54,18,.08],[95,30,1],[143,32,1]])
  for(let x=3;x<140;x++) {
    const line = Array.from({length:64},(_,y)=>read(layer,x,y,M))
    assert.ok(Math.max(...line)>.055, 'gap at '+x)
    const width=line.filter(n=>n>.018).length
    if(x<50) assert.ok(width<=2,'light touch')
    if(x>100) assert.ok(width>=8,'firm touch')
  }
})

test('mask seals bare paper and a dry stain across tiles, then peels without lifting either', () => {
  const layer = new Layer(134,92)
  stroke(layer,'paint',{size:12,color:'#bb0011'},[[22,44],[59,44]])
  layer.dry()
  const red=read(layer,55,44,R)
  stroke(layer,'mask',{size:10},[[18,44],[105,44]])
  assert.ok(layer.masked)
  assert.ok(layer.at(64,44)?.clone().masked)
  stroke(layer,'paint',{size:65,water:99,color:'#009bea'},[[11,22],[121,29]])
  for (const tool of ['wet','smudge','erase','lift','dry'] as const)
    stroke(layer, tool,{size:32},[[28,27],[70,44]])
  for(let i=0;i<30;i++) layer.step('rough',{x:.03,y:.42})
  layer.dry()
  for(let x=24;x<99;x++){
    assert.equal(read(layer,x,44,BOUND),-1)
    assert.equal(read(layer,x,44,W),0)
  }
  assert.ok(read(layer,84,35,M)>0)
  layer.peel()
  assert.equal(layer.masked,false)
  assert.equal(read(layer,55,44,R),red)
  assert.equal(read(layer,84,44,M),0)
  assert.equal(read(layer,55,44,BOUND),read(layer,55,44,M))
  stroke(layer,'paint',{size:11},[[84,44]])
  assert.ok(read(layer,84,44,M)>0)
})
