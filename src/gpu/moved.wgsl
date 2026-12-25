// Print and zoom draw a rectangle of output pixels. After water steps the
// zoomed view instead draws the tiles they stamped, from a list made on the GPU.
// A first step other than zero selects the list. Both share one entry point,
// because WebKit holds up all GPU work while it compiles each of them.
struct Region { size:vec2u, origin:vec2u, scale:u32, wrap:u32, first:u32, last:u32 }
@group(0) @binding(11) var<uniform> strip:Region;
// Room for 1368 tiles. fits() in page.js stops at 1364.
struct List { counts:array<vec4u,2>, tiles:array<vec4u,342> }
@group(0) @binding(15) var<uniform> list:List;
// Changes show up to halo cells (viewport.ts) outside a tile. Dispatch whole
// workgroups there, leaving room for the filtered brush directions.
const halo=6;
const margin=8;
// The corner of a listed tile, then one bit for each listed neighbour.
fn tileAt(i:u32)->vec3i{
  let v=list.tiles[i>>2u][i&3u];
  let k=v&0xffffu;
  return vec3i(64*vec2i(vec2u(k%cfg.size.z,k/cfg.size.z)),i32(v>>16u));
}
// Leave the surroundings to a neighbour that is also in the list.
fn handled(tile:vec3i,local:vec2i,side:i32)->bool{
  let q=vec2u(select(vec2i(0),vec2i(1),local>=vec2i(0))+select(vec2i(0),vec2i(1),local>=vec2i(side)));
  return ((u32(tile.z)>>(3u*q.y+q.x))&1u)!=0u;
}
