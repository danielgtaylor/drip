// Same orientation field as printPaint.ts, evaluated directly from the
// current simulation buffers. The 2-cell filter halo needs another cell
// for each height derivative. Workgroups share those boundary samples.
@group(0) @binding(5) var<storage,read> sites:array<u32>;
@group(0) @binding(6) var result:texture_storage_2d<rgba8unorm,write>;
var<workgroup> axes:array<vec2f,144>;
var<workgroup> rows:array<vec2f,96>;
fn oilAt(p:vec2i)->f32 {
  return state[ix(clamp(p,vec2i(0),vec2i(cfg.size.xy)-1))].oil;
}
@compute @workgroup_size(8,8)
fn orientation(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) n:u32) {
  // One further cell on each side feeds the linear filter.
  var corner=vec2i(8u*group.xy+max(strip.origin/strip.scale,vec2u(1)))-1;
  if(strip.first!=0u){
    let tile=tileAt(group.z);
    let local=8*vec2i(group.xy)-margin;
    if(handled(tile,local,64)){return;}
    corner=tile.xy+local;
  }
  let base=corner-2;
  for(var j=n;j<144u;j+=64u) {
    let p=clamp(base+vec2i(i32(j%12u),i32(j/12u)),vec2i(0),vec2i(cfg.size.xy)-1);
    let u=vec2i(1,0);
    let dx=oilAt(p+u)-oilAt(p-u);
    let dy=oilAt(p+u.yx)-oilAt(p-u.yx);
    axes[j]=vec2f(dx*dx-dy*dy,2.*dx*dy)/(dx*dx+dy*dy+.004);
  }
  workgroupBarrier();
  for(var j=n;j<96u;j+=64u){
    let i=j+4u*(j/8u);
    rows[j]=axes[i]+axes[i+4u]+4.*(axes[i+1u]+axes[i+3u])+6.*axes[i+2u];
  }
  workgroupBarrier();
  let p=corner+vec2i(vec2u(n&7u,n>>3u));
  if(!onPage(p)){return;}
  let v=rows[n]+rows[n+32u]+4.*(rows[n+8u]+rows[n+24u])+6.*rows[n+16u];
  let i=ix(p);
  let trap=f32((sites[i>>2u]>>((i&3u)*8u))&255u);
  textureStore(result,p,vec4f((128.+v*(127./256.))/255.,trap/255.,state[i].oil*2.6));
}
