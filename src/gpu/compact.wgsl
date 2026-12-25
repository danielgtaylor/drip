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
// Many cells only dry a little, so keep just the words that changed. A row
// of 32 cells has one mask for the grain and one for each field of Words.
// Its changed words follow in that order, from the first cell to the last.
// Exactly one lane owns each packed word of four grain sites.
struct Row { row:u32, first:u32, masks:array<u32,7> }
@group(0) @binding(0) var<storage,read_write> totals:array<atomic<u32>,2>;
@group(0) @binding(5) var<storage,read> oldSites:array<u32>;
@group(0) @binding(6) var<storage,read_write> sites:array<u32>;
@group(0) @binding(7) var<storage,read_write> rows:array<Row>;
@group(0) @binding(8) var<storage,read_write> words:array<u32>;

fn difference(j:u32)->array<u32,7>{
  let item=index[j>>5u];
  let bit=1u<<(j&31u);
  var b=Words();
  if((item.y&bit)!=0u){b=saved[item.x+countOneBits(item.y&(bit-1u))];}
  let i=4096u+j;
  let a=live[i];
  var grains=0u;
  if((i&3u)==0u){grains=sites[i>>2u]^oldSites[i>>2u];}
  return array<u32,7>(grains,a.w^b.w,a.m^b.m,a.rg^b.rg,a.bf^b.bf,a.bound^b.bound,damp[i]^b.oil);
}

var<workgroup> masks:array<atomic<u32>,7>;
@compute @workgroup_size(32)
fn compare(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let row=group.y*128u+group.x;
  var diff=difference(32u*row+lane);
  for(var k=0u;k<7u;k++){if(diff[k]!=0u){atomicOr(&masks[k],1u<<lane);}}
  workgroupBarrier();
  if(lane==0u){
    var item=Row(row,0u,array<u32,7>());
    var n=0u;
    for(var k=0u;k<7u;k++){
      item.masks[k]=atomicLoad(&masks[k]);
      n+=countOneBits(item.masks[k]);
    }
    if(n==0u){return;}
    item.first=atomicAdd(&totals[1],n);
    rows[atomicAdd(&totals[0],1u)]=item;
  }
}

@compute @workgroup_size(32)
fn packChanges(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  var item=rows[group.y*256u+group.x];
  var diff=difference(32u*item.row+lane);
  let bit=1u<<lane;
  var at=item.first;
  for(var k=0u;k<7u;k++){
    let mask=item.masks[k];
    if((mask&bit)!=0u){words[at+countOneBits(mask&(bit-1u))]=diff[k];}
    at+=countOneBits(mask);
  }
}

@compute @workgroup_size(32)
fn flip(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let id=group.y*256u+group.x;
  if(id>=arrayLength(&rows)){return;}
  var item=rows[id];
  var diff=array<u32,7>();
  let bit=1u<<lane;
  var at=item.first;
  for(var k=0u;k<7u;k++){
    let mask=item.masks[k];
    if((mask&bit)!=0u){diff[k]=words[at+countOneBits(mask&(bit-1u))];}
    at+=countOneBits(mask);
  }
  let i=4096u+32u*item.row+lane;
  let c=live[i];
  live[i]=Words(c.w^diff[1],c.m^diff[2],c.rg^diff[3],c.bf^diff[4],c.bound^diff[5],c.oil);
  damp[i]^=diff[6];
  if(diff[0]!=0u){sites[i>>2u]^=diff[0];}
}
