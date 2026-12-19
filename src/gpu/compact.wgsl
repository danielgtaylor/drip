// Undo during water-only editing. Skip cells with no film, no moisture
// and no stain. Leave the static oil height in place and use its 32 bits
// in the snapshot for fibre moisture. No quantization during undo.
// The layout matches Stored in common.wgsl. Keep all bits as u32. An
// XOR of two ordinary floats can itself represent a NaN or a subnormal.
struct Words { w:u32, m:u32, rg:u32, bf:u32, bound:u32, oil:u32 }
@group(0) @binding(0) var<storage,read_write> size:atomic<u32>;
@group(0) @binding(1) var<storage,read_write> live:array<Words>;
@group(0) @binding(2) var<storage,read_write> damp:array<u32>;
@group(0) @binding(3) var<storage,read_write> index:array<vec2u>;
@group(0) @binding(4) var<storage,read_write> saved:array<Words>;

var<workgroup> bits:atomic<u32>;
@compute @workgroup_size(32)
fn tally(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let row=group.y*128u+group.x;
  let i=4096u+32u*row+lane;
  var c=live[i];
  c.oil=damp[i];
  if(nonzero(c)){atomicOr(&bits,1u<<lane);}
  workgroupBarrier();
  if(lane==0u){
    let mask=atomicLoad(&bits);
    var first=0u;
    if(mask!=0u){first=atomicAdd(&size,countOneBits(mask));}
    index[row]=vec2u(first,mask);
  }
}

@compute @workgroup_size(128)
fn save(@builtin(global_invocation_id) id:vec3u){
  let j=id.y*4096u+id.x;
  let item=index[j>>5u];
  let bit=1u<<(j&31u);
  if((item.y&bit)==0u){return;}
  let i=4096u+j;
  var c=live[i];c.oil=damp[i];
  saved[item.x+countOneBits(item.y&(bit-1u))]=c;
}

@compute @workgroup_size(128)
fn restore(@builtin(global_invocation_id) id:vec3u){
  let j=id.y*4096u+id.x;
  let item=index[j>>5u];
  let bit=1u<<(j&31u);
  var c=Words();
  if((item.y&bit)!=0u){c=saved[item.x+countOneBits(item.y&(bit-1u))];}
  let i=4096u+j;
  damp[i]=c.oil;c.oil=live[i].oil;live[i]=c;
}
fn nonzero(c:Words)->bool{
  return (c.w|c.m|c.rg|c.bf|c.bound|c.oil)!=0u;
}

@group(0) @binding(9) var<storage,read_write> used:array<u32>;
@compute @workgroup_size(128)
fn occupancy(@builtin(workgroup_id) tile:vec3u,@builtin(local_invocation_index) lane:u32){
  for(var i=(tile.x+1u)*4096u+lane;i<(tile.x+2u)*4096u;i+=128u){
    var cell=live[i];cell.oil=damp[i];
    if(nonzero(cell)){atomicOr(&bits,1u);break;}
  }
  workgroupBarrier();
  if(lane==0u){used[tile.x]=atomicLoad(&bits);}
}

// Seal a completed contact (including any flow since release) into a
// symmetric difference. The same bits can undo and redo without rounding.
// Exactly one lane owns each packed word of four grain sites.
struct Change { pixel:u32, grain:u32, value:Words }
@group(0) @binding(5) var<storage,read> oldSites:array<u32>;
@group(0) @binding(6) var<storage,read_write> sites:array<u32>;
@group(0) @binding(7) var<storage,read_write> ranges:array<vec2u>;
@group(0) @binding(8) var<storage,read_write> changes:array<Change>;

fn toggled(a:Words,b:Words)->Words{
  return Words(a.w^b.w,a.m^b.m,a.rg^b.rg,a.bf^b.bf,a.bound^b.bound,a.oil^b.oil);
}

fn difference(j:u32)->Change{
  let item=index[j>>5u];
  let bit=1u<<(j&31u);
  var before=Words();
  if((item.y&bit)!=0u){before=saved[item.x+countOneBits(item.y&(bit-1u))];}
  let i=4096u+j;
  var c=live[i];c.oil=damp[i];
  var grains=0u;
  if((i&3u)==0u){grains=sites[i>>2u]^oldSites[i>>2u];}
  return Change(i,grains,toggled(c,before));
}

@compute @workgroup_size(32)
fn compare(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let row=group.y*128u+group.x;
  let diff=difference(32u*row+lane);
  if(nonzero(diff.value)||diff.grain!=0u){atomicOr(&bits,1u<<lane);}
  workgroupBarrier();
  if(lane==0u){
    let mask=atomicLoad(&bits);
    var first=0u;
    if(mask!=0u){first=atomicAdd(&size,countOneBits(mask));}
    ranges[row]=vec2u(first,mask);
  }
}

@compute @workgroup_size(128)
fn packChanges(@builtin(global_invocation_id) id:vec3u){
  let j=id.y*4096u+id.x;
  let row=ranges[j>>5u];
  let bit=1u<<(j&31u);
  if((row.y&bit)==0u){return;}
  changes[row.x+countOneBits(row.y&(bit-1u))]=difference(j);
}

@compute @workgroup_size(128)
fn flip(@builtin(global_invocation_id) id:vec3u){
  if(id.x>=arrayLength(&changes)){return;}
  let diff=changes[id.x];
  let i=diff.pixel;
  if(i==0u){return;}
  var c=live[i];
  let height=c.oil;
  c.oil=damp[i];
  c=toggled(c,diff.value);
  damp[i]=c.oil;
  c.oil=height;
  live[i]=c;
  if(diff.grain!=0u){sites[i>>2u]^=diff.grain;}
}
