struct Cell { w: f32, m: f32, r: f32, g: f32, b: f32, flakes: f32, bound: f32, oil: f32 }
struct Data {
  size: vec4u,
  args: vec4f,
  opt: vec4f,
  extra: vec4f,
}

struct Stored {w:f32,m:f32,rg:u32,bf:u32,bound:f32,oil:f32}
fn decode(v:Stored)->Cell{
  let a=unpack2x16float(v.rg); let b=unpack2x16float(v.bf);
  return Cell(v.w,v.m,a.x,a.y,b.x,b.y,v.bound,v.oil);
}
fn encode(v:Cell)->Stored{
  return Stored(v.w,v.m,pack2x16float(vec2f(v.r,v.g)),pack2x16float(vec2f(v.b,v.flakes)),v.bound,v.oil);
}
// Tile zero is a permanently dry sentinel. Pointers are one-based.
// The second half of tiles translates world tile IDs to packed slots.
@group(0) @binding(0) var<uniform> cfg: Data;
@group(0) @binding(1) var<storage,read_write> state: array<Stored>;
@group(0) @binding(2) var<storage,read_write> moisture: array<f32>;
@group(0) @binding(3) var<storage,read> paper: array<vec4f>;
@group(0) @binding(4) var<storage,read> tiles: array<u32>;
fn pixel(id:vec3u)->vec2i{
  let t=tiles[id.z];return vec2i(vec2u(t%cfg.size.z,t/cfg.size.z)*64u+id.xy);
}
// The tiles of an indirect dispatch, listed by gather in flow.wgsl. This is
// a uniform because lighting already binds the eight storage buffers that
// every device allows.
@group(0) @binding(13) var<uniform> wetTiles: array<vec4u,1024>;
fn listed(id:vec3u)->vec3u{
  let k=id.z+8u;return vec3u(id.xy,wetTiles[k>>2u][k&3u]);
}
fn onPage(p:vec2i)->bool {return all(vec2u(p)<cfg.size.xy);}
fn slot(p:vec2i)->u32{
  if(!onPage(p)){return 0u;}
  let q=vec2u(p)>>vec2u(6u);
  return tiles[cfg.size.z*cfg.size.w+q.y*cfg.size.z+q.x];
}
fn inside(p:vec2i)->bool {return slot(p)>0u;}
fn ix(p:vec2i)->u32 {
  let q=vec2u(p)&vec2u(63u);return slot(p)*4096u+q.y*64u+q.x;
}
fn readCell(i:u32)->Cell {return decode(state[i]);}
fn storeCell(i:u32,c:Cell){state[i]=encode(c);}
fn sample(p:vec2i)->Cell {return readCell(ix(p));}
fn direction()->vec2i {return select(vec2i(1,0),vec2i(0,1),(u32(cfg.extra.x)&1u)!=0u);}

fn pattern(p: vec2i) -> vec4f {
  return paper[((u32(p.y) & 511u) << 9u) | (u32(p.x) & 511u)];
}
fn sat(x:f32) -> f32 { return clamp(x,0.0,1.0); }
fn dyes(c:Cell) -> vec4f { return vec4f(c.r,c.g,c.b,c.flakes); }
