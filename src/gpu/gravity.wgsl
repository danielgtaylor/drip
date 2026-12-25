// Approximate downhill transport on a single state field. The uniform
// stride is the same on the entire page. Its smaller component dithers with
// time, preserving the long-term slope without a second destination.
struct Slope {
  stride: vec2i, vertical: u32, first: u32,
  dir: vec2f, pull: f32, scale: f32,
  travel: f32,
}
@group(0) @binding(5) var<uniform> slope: Slope;
@group(0) @binding(6) var<storage,read_write> outgoing: array<f32>;
struct Pool { depth:f32, loose:f32, score:f32, span:f32, peak:f32, clarity:f32 }
@group(0) @binding(7) var<storage,read_write> pools: array<Pool>;

fn rate(p:vec2i,c:Cell)->f32 {
  if(c.w<.29 || slope.pull<=0.0){return 0.0;}
  let d=slope.stride;
  let q=p+d;
  if(!inside(q)){return 0.0;}
  let b=sample(q);
  if(b.w<.025){return 0.0;}
  let hops=max(abs(d.x),abs(d.y));
  var peak=b.oil;
  for(var j=1;j<hops;j++){
    let v=sample(p+vec2i(round(vec2f(d)*f32(j)/f32(hops))));
    if(v.w<.025){return 0.0;}
    peak=max(peak,v.oil);
  }
  let t=pattern(p);
  let drag=.22+cfg.opt.x*(.28*t.x+.49*t.z);
  let flow=min(.73,slope.pull*sat((c.w-drag)*.72)*max(0.0,1.0-.43*t.y-.63*t.z));
  let side=2*vec2i(d.y,-d.x);
  let shoulder=min(sample(q+side).w,sample(q-side).w);
  let fraction=flow*(.25+.75*sat(1.6*shoulder));
  return c.w*fraction*sat(1.0+(c.oil-peak)/c.w);
}

var<workgroup> totals:array<vec2f,64>;
@compute @workgroup_size(8,8)
fn plan(@builtin(global_invocation_id) index:vec3u,@builtin(local_invocation_index) lane:u32){
  let id=listed(index);
  let i=(id.z+1u)*4096u+id.y*64u+id.x;
  let p=pixel(id);
  let c=readCell(i);
  outgoing[i]=rate(p,c);
  totals[lane]=vec2f(c.w,max(0.0,c.m-select(c.bound,c.m,c.bound<0.)));
  workgroupBarrier();
  if(lane<8u){
    var row=vec2f(0);
    for(var k=0u;k<64u;k+=8u){row+=totals[k+lane];}
    totals[lane]=row;
  }
  workgroupBarrier();
  if(lane==0u){
    var total=vec2f(0);
    for(var k=0u;k<8u;k++){total+=totals[k];}
    pools[(id.z+1u)*64u+id.y+(id.x>>3u)]=Pool(total.x,total.y,0,0,0,0);
  }
}

// Every source has one distinct receiver in the opposite band. Thus the
// two updates can write in place without racing or atomically adding dye.
// For the first set of transfers predict space created downstream. The
// second set already sees that space. Concentration may include new inflow.
fn pour(id:vec3u,parity:u32){
  let i=(id.z+1u)*4096u+id.y*64u+id.x;
  let volume=outgoing[i];
  if(volume<=0.0){return;}
  let p=pixel(id);
  let major=select(p.x,p.y,slope.vertical==1u);
  if(u32((major/max(abs(slope.stride.x),abs(slope.stride.y)))&1)!=parity){return;}
  let j=ix(p+slope.stride);
  var a=readCell(i);var b=readCell(j);
  let dest=b.w-select(0.0,.82*outgoing[j],parity==slope.first);
  let room=sat(1.22+.12*a.w-.33*dest);
  let w=min(a.w,volume*sat(1.35*dest)*room*room);
  let m=max(0.0,a.m-a.bound)*min(1.0,w/max(a.w,1e-12));
  let d=dyes(a)*(m/max(a.m,1e-12));
  storeCell(i,Cell(max(0.0,a.w-w),a.m-m,a.r-d.x,a.g-d.y,a.b-d.z,a.flakes-d.w,a.bound,a.oil));
  storeCell(j,Cell(b.w+w,b.m+m,b.r+d.x,b.g+d.y,b.b+d.z,b.flakes+d.w,b.bound,b.oil));
}
@compute @workgroup_size(8,8)
fn even(@builtin(global_invocation_id) id:vec3u){pour(listed(id),slope.first);}
@compute @workgroup_size(8,8)
fn odd(@builtin(global_invocation_id) id:vec3u){pour(listed(id),1u-slope.first);}

// Separate the pressure map from the much smaller list of active
// channels. Only peaks that collect enough liquid can become outlets.
fn bucket(x:vec2i)->u32{
  let p=vec2u(x)&vec2u(63u);
  return slot(x)*64u+(p.y&56u)+(p.x>>3u);
}
@compute @workgroup_size(8,8)
fn pressure(@builtin(global_invocation_id) id:vec3u){
  let p=pixel(vec3u(id.xy*8u+4u,id.z));
  if(!onPage(p)){return;}
  let k=bucket(p);
  let depth=pools[k].depth/64.0;
  let g=cfg.extra.w;
  if(depth<.24 || g<=.16){return;}
  let dir=slope.dir;
  let edge=p+vec2i(round(dir*9.0));
  if(!inside(edge)||pools[bucket(edge)].depth>depth*27.0){return;}
  let normal=vec2f(dir.y,-dir.x);
  var volume=0.0;var mass=0.0;var peak=0.0;
  for(var row=0;row<8;row++){
    var feed=0.0;
    for(var s=-2;s<=2;s++){
      let loc=p-vec2i(round(8.0*(dir*f32(row)+normal*f32(s))));
      let j=bucket(loc);
      let w=pools[j].depth;
      let factor=1.0-.21*abs(f32(s));
      peak=max(peak,w*factor/64.0);
      feed+=max(0.0,w-24.0)*factor;
      mass+=pools[j].loose*factor;
    }
    if(feed<9.0){break;}
    volume+=feed;
  }
  if(volume<260.0){return;}
  let concentration=mass/volume;
  let clarity=1.0-sat(5.0*concentration);
  let resistance=1.0+9.0*sat((concentration-.57)*3.9);
  let head=g*max(0.0,peak-1.12-.89*clarity)/(sqrt(cfg.args.z)*resistance);
  let wet=volume+.25*min(mass,volume);
  let score=head*wet*(1.0+.58*pattern(p).z);
  if(head<.3 || score<300.0){return;}
  pools[k].score=score;
  pools[k].span=clamp(sqrt(wet)*.39,7.0,24.0);
  pools[k].peak=peak;
  pools[k].clarity=clarity;
}

struct Run {
  pos:vec2f, start:vec2f, origin:vec2f, velocity:vec2f,
  axis:vec2f, span:f32, radius:f32, feed:f32, pin:f32, drift:f32, track:u32,
}
struct List {
  count:atomic<u32>, n:u32, launched:u32, dropped:u32,
  candidates:array<vec2i,1024>, runs:array<Run,192>, fronts:array<vec2f,192>, spans:array<f32,1024>, order:array<u32,1024>,
  nodes:array<u32,192>, paths:array<vec2f,98304>,
}
@group(0) @binding(8) var<storage,read_write> list: List;
@compute @workgroup_size(8,8)
fn peaks(@builtin(global_invocation_id) id:vec3u){
  let p=pixel(vec3u(id.xy*8u+4u,id.z));
  if(!onPage(p)){return;}
  let s=pools[bucket(p)].score;
  if(s<=0.0){return;}
  for(var y=-8;y<=8;y+=8){
    for(var x=-8;x<=8;x+=8){
      if(pools[bucket(p+vec2i(x,y))].score>s){return;}
    }
  }
  let n=atomicAdd(&list.count,1u);
  if(n<1024u){list.candidates[n]=p;}
}

// Check each candidate in parallel before the compact final selection.
@compute @workgroup_size(64)
fn qualify(@builtin(global_invocation_id) id:vec3u){
  let j=id.x;let count=min(1024u,atomicLoad(&list.count));
  if(j>=count){return;}
  list.spans[j]=0.0;
  let p=list.candidates[j];
  let c=pools[bucket(p)];
  let side=vec2f(slope.dir.y,-slope.dir.x);
  // Ranking the short candidate list costs less than serializing its
  // construction. Spatial ties are independent of workgroup launch order.
  var rank=0u;var blocked=false;
  for(var k=0u;k<count;k++){
    let q=list.candidates[k];
    let v=pools[bucket(q)].score;
    if(v>c.score || (v==c.score && bucket(q)<bucket(p))){
      rank++;
      let d=vec2f(q-p);
      if(abs(dot(d,slope.dir))<=26.0 && abs(dot(d,side))<=1.9*c.span){blocked=true;}
    }
  }
  list.order[rank]=j;
  if(c.score<500.0 || blocked){return;}
  var span=c.span;
  for(var k=0u;k<list.n;k++){
    let r=list.runs[k];
    if(r.feed<=0.0 || (r.pin>0.0 && pools[bucket(vec2i(r.origin))].score<=0.0)){continue;}
    span=compete(vec2f(p),span,r);
    if(span<7.0){return;}
  }
  list.spans[j]=span;
}
fn compete(origin:vec2f,span:f32,r:Run)->f32{
  if(distance(r.pos,origin)<28.0){return 0.0;}
  let d=origin-r.start;
  let along=dot(d,r.axis);
  let across=abs(dot(d,vec2f(r.axis.y,-r.axis.x)));
  if(along > -28.0 && along<max(38.0,dot(r.pos-r.start,r.axis)+21.0)){
    return min(span,(across/sqrt(slope.scale)-r.span*1.35-8.0)*.55);
  }
  return span;
}

// Every stream owns a track independent of its rank. Test cross sections
// of the actual bends, including a narrow shoulder on either side. Once
// severed, water below the cut can still collect and launch its own drip.
var<workgroup> broken:atomic<u32>;
@compute @workgroup_size(64)
fn continuity(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let j=group.x;
  if(j<list.n){
    let r=list.runs[j];
    let base=r.track*512u;
    let count=list.nodes[r.track];
    for(var i=lane+1u;i<count;i+=64u){
      let a=list.paths[base+i-1u];
      let v=list.paths[base+i]-a;
      let side=select(vec2i(0,1),vec2i(1,0),abs(v.x)<=abs(v.y));
      let steps=ceil(max(abs(v.x),abs(v.y)));
      for(var s=1.0;s<=steps;s+=1.0){
        let p=vec2i(a+v*(s/steps));
        var wet=sample(p).w;
        for(var k=1;k<=3 && wet<.015;k++){
          wet=max(wet,max(sample(p+side*k).w,sample(p-side*k).w));
        }
        if(wet<.015){atomicOr(&broken,1u);break;}
      }
    }
  }
  workgroupBarrier();storageBarrier();
  if(lane==0u && atomicLoad(&broken)!=0u){list.runs[j].feed=0.0;}
}

// Greedy allocation is deliberately confined to the compact peak list.
// The rank removes one source of drift but cannot guarantee cross-device parity.
@compute @workgroup_size(1)
fn outlets(){
  var n=0u;
  var occupied:array<u32,6>;
  for(var j=0u;j<list.n;j++){
    var r=list.runs[j];
    if(r.feed<=0.0){continue;}
    if(r.pin>0.0){
      let pool=pools[bucket(vec2i(r.origin))];
      if(pool.score<=0.0){continue;}
      r.pin=max(0.0,r.pin-clamp(sqrt(pool.score)*.0037,.072,.38));
      if(r.pin==0.0){list.launched++;}
    }
    occupied[r.track>>5u]|=1u<<(r.track&31u);
    list.runs[n]=r;n++;
  }
  let count=atomicLoad(&list.count);
  if(count>1024u){list.dropped+=count-1024u;}
  let prior=n;
  for(var pos=0u;pos<min(count,1024u);pos++){
    let j=list.order[pos];
    var span=list.spans[j];
    if(span<=0.0){continue;}
    let p=list.candidates[j];
    let c=pools[bucket(p)];
    let origin=vec2f(p);
    for(var k=prior;k<n;k++){
      span=compete(origin,span,list.runs[k]);
      if(span<7.0){break;}
    }
    if(span<max(7.0,c.span*.45)){continue;}
    let strength=c.score*span*span/(c.span*c.span);
    if(strength<500.0){continue;}
    if(n>=192u){list.dropped++;continue;}
    let resistance=clamp(1.0+c.clarity*.7+pattern(p+vec2i(11,-7)).z*.81,.8,1.9);
    let wait=resistance-clamp(sqrt(strength)*.0037,.072,.38);
    var slotId=0u;
    for(var word=0u;word<6u;word++){
      let freeBits=~occupied[word];
      if(freeBits!=0u){
        let bit=countTrailingZeros(freeBits);
        slotId=word*32u+bit;
        occupied[word]|=1u<<bit;
        break;
      }
    }
    list.nodes[slotId]=1u;
    list.paths[slotId*512u]=origin;
    list.runs[n]=Run(origin,origin,origin,vec2f(0),slope.dir,span,span*.44,c.peak*9.0*span/c.span,wait,0.0,slotId);
    n++;
  }
  list.n=n;
}
