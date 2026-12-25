// List the tiles moved by water between two steps that reach into the crop.
@group(0) @binding(9) var<storage,read> flowing:array<u32>;
struct Queue { counts:array<atomic<u32>,8>, tiles:array<u32> }
@group(0) @binding(10) var<storage,read_write> queue:Queue;
fn moved(t:vec2i)->bool{
  if(any(t<vec2i(0))||any(t>=vec2i(cfg.size.zw))){return false;}
  let stamp=flowing[1u+u32(t.y)*cfg.size.z+u32(t.x)];
  return stamp>=strip.first&&stamp<=strip.last;
}
@compute @workgroup_size(64)
fn gather(@builtin(global_invocation_id) id:vec3u){
  let t=vec2i(vec2u(id.x%cfg.size.z,id.x/cfg.size.z));
  if(!moved(t)){return;}
  let lo=(64*t-halo)*i32(strip.scale);
  let hi=(64*t+64+halo)*i32(strip.scale);
  if(any(hi<=vec2i(strip.origin))||any(lo>=vec2i(strip.origin+strip.size))){return;}
  var near=0u;
  for(var k=0;k<9;k++){
    if(k!=4&&moved(t+vec2i(k%3,k/3)-1)){near|=1u<<u32(k);}
  }
  atomicAdd(&queue.counts[2],1u);
  queue.tiles[atomicAdd(&queue.counts[6],1u)]=id.x|(near<<16u);
}
