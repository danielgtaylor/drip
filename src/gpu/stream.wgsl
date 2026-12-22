// Allocate overlapping catchments to disjoint pixel sets. Reuse the
// outflow scratch for claims after the last bulk pass. A workgroup owns
// one stream and every pixel it reads or writes throughout the transfer.
@group(0) @binding(9) var<storage,read_write> owner:array<atomic<u32>>;
@group(0) @binding(10) var<storage,read_write> sites:array<atomic<u32>>;
@group(0) @binding(11) var<storage,read_write> flowing:array<atomic<u32>>;
var<workgroup> grains:array<f32,64>;
var<workgroup> grade:f32;
const LANES=64u;

var<workgroup> current:Run;
var<workgroup> weights:array<vec4f,64>;
var<workgroup> colors:array<vec4f,64>;
var<workgroup> splitDye:array<vec4f,64>;
var<workgroup> mixed:vec4f;
var<workgroup> splitMix:vec4f;
var<workgroup> sums:vec4f;
var<workgroup> throat:f32;
var<workgroup> head:f32;
var<workgroup> soaked:f32;
fn bead(q:vec2f,r:f32)->f32{
  let inset=r*1.28-length(q);
  return sat(inset+.5)*(.72+sat(inset/r));
}
fn bank(c:Cell)->f32{return select(c.oil,32.,c.bound<0.);}
fn guide(r:Run)->Run{
  var a=r;
  let dir=slope.dir;
  let normal=vec2f(-dir.y,dir.x);
  let ahead=pools[bucket(vec2i(r.start+8.0*r.axis))].depth;
  if(ahead>48.0 && ahead>.58*pools[bucket(vec2i(r.start))].depth){a.start+=r.axis*.44;}
  let g=cfg.extra.w;
  let drag=.95+.29*pattern(vec2i(r.origin+normal*5.0)).z+.28*pattern(vec2i(r.pos)).z;
  let speed=min(19.0,g*clamp(.48+.4*pow(r.feed,.59),1.0,12.0)*drag*slope.travel/sqrt(cfg.args.z));
  let reach=max(4.0,r.radius);
  let aim=r.pos+dir*reach;
  let left=vec2i(aim+normal*reach);
  let right=vec2i(aim-normal*reach);
  let gradient=.68*(sat(sample(left).w)-sat(sample(right).w))-.77*(pattern(left).z-pattern(right).z);
  let bias=pattern(vec2i(aim*.35)).z;
  let stick=(1.0-.76*sat(sample(vec2i(aim)).oil*3.0))*(1.22-.65*g);
  let drift=clamp(stick*(gradient+.64*bias)/(1.0+r.feed/80.0),-.53,.53);
  a.drift=mix(r.drift,drift,.32);
  a.velocity=mix(r.velocity,(dir+a.drift*normal)*speed,.46);
  // Test a fan of routes. A deeper head can overtop a ridge. Restrict
  // lateral motion when the receiving paper is beginning to dry.
  let center=sample(vec2i(r.pos));
  head=center.oil+max(.38+.115*sqrt(r.feed),min(6.0,.49*center.w));
  let len=length(a.velocity);
  let reachOil=len+min(5.0,r.radius*.57)+2.0;
  var best=-1000.0;
  var route=a.velocity;
  for(var k=0;k<13;k++){
    let phi=f32((k+1)/2)*.26*select(-1.0,1.0,(k&1)==1);
    let axis=dir*cos(phi)+normal*sin(phi);
    var crest=0.0;
    let side=vec2f(-axis.y,axis.x)*min(4.5,r.radius*.57);
    for(var h=1.0;h<=reachOil;h+=1.0){
      let p=r.pos+h*axis;
      let height=.6*bank(sample(vec2i(p)))+.2*(bank(sample(vec2i(p+side)))+bank(sample(vec2i(p-side))));
      crest=max(crest,height*(1.1-.38*h/reachOil));
    }
    if(k==0 && crest<.02 && center.oil<.02){break;}
    let block=max(0.0,crest-.86*head);
    let score=.73*cos(phi)+.38*dot(axis,a.velocity)/max(.01,len)-1.12*block-.07*crest;
    if(score>best){
      best=score;
      route=axis*len*(.7*cos(phi)+.3)/(1.0+block);
    }
  }
  a.velocity=clamp(r.pos+route,vec2f(0),vec2f(cfg.size.xy)-.01)-r.pos;
  if(length(a.velocity)<.01 || !inside(vec2i(r.pos+a.velocity))){a.feed=0.0;}
  let front=r.pos+a.velocity+dir*5.0;
  soaked=.5*(sat(1.8*(sample(vec2i(front-16.0*normal)).w-.06))+sat(1.8*(sample(vec2i(front+16.0*normal)).w-.06)));
  return a;
}
fn profile(r:Run,q:vec2f,tip:f32,damp:f32,feed:f32,t:vec4f)->vec2f{
  let len=length(r.velocity);
  let d=r.velocity/len;
  let u=dot(q,d);
  let v=dot(q,vec2f(d.y,-d.x));
  let radius=mix(r.radius,tip,sat(u/len));
  let neck=1.0-(1.0-damp)*(.16+.24*sat(1.0-feed/37.0));
  let rough=.52*t.x+.32*t.z+damp*(.45*radius*t.z+1.5*t.y);
  let f=sat((radius*neck-abs(v)-rough)*(.85-.62*damp)+.47);
  let body=sat(.5+u/(1.4*r.radius))-sat(.5+(u-len)/(1.4*tip));
  let weight=f*max(0.0,body)+(1.0-damp)*bead(q-r.velocity,tip);
  let split=.12+.76*sat(.5+v/radius);
  return vec2f(split,1.0-split)*weight;
}

@compute @workgroup_size(64)
fn reserve(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) group:vec3u){
  let j=group.x;
  if(lane==0u){
    current=Run();
    if(j<list.n){
      current=list.runs[j];
      if(current.pin<=0.0){
        current=guide(current);
        list.runs[j]=current;
        list.fronts[j]=vec2f(head,soaked);
      }
    }
  }
  let r=workgroupUniformLoad(&current);
  if(r.pin>0.0 || r.feed<=0.0){return;}
  let end=r.pos+r.velocity;
  let maxTip=clamp(slope.scale*7.5*(1.0+2.18*soaked),1.1,30.0);
  for(var part=0;part<2;part++){
    let tip=part==1;
    let start=select(r.start,r.pos,tip);
    let finish=select(r.start,end,tip);
    let pad=select(r.span*1.75,max(1.28*r.radius,1.28*maxTip)+2.0,tip);
    let corner=vec2i(floor(min(start,finish)-pad));
    let span=vec2i(ceil(max(start,finish)+pad))-corner+1;
    for(var k=i32(lane);k<span.x*span.y;k+=i32(LANES)){
      let p=corner+vec2i(k%span.x,k/span.x);
      if(!inside(p)){continue;}
      let q=vec2f(p)+.5-start;
      let u=select(0.0,sat(dot(q,r.velocity)/max(.0001,dot(r.velocity,r.velocity))),tip);
      let dist=length(q-u*r.velocity);
      if(dist>pad){continue;}
      let weight=select(256.0-dist,512.0-dist,tip);
      let claim=(u32(weight*8192.0)<<8u)|(j+1u);
      atomicMax(&owner[ix(p)],claim);
    }
  }
}
fn owns(i:u32,j:u32)->bool{return (atomicLoad(&owner[i])&255u)==j+1u;}

@compute @workgroup_size(64)
fn streams(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) group:vec3u){
    let j=group.x;
    if(lane==0u){
      current=Run();
      if(j<list.n){
        current=list.runs[j];
        let front=list.fronts[j];
        head=front.x;soaked=front.y;
        let endpoint=ix(vec2i(current.pos+current.velocity));
        if(current.pin<=0.0 && (!owns(endpoint,j) || readCell(endpoint).bound<0.)){
          current.feed=0.0;
          list.runs[j]=current;
        }
      }
    }
    let r=workgroupUniformLoad(&current);
    if(r.pin>0.0 || r.feed<=0.0){return;}
    let len=length(r.velocity);
    let dir=r.velocity/len;
    let speed=clamp((.023+.017*cfg.extra.w)*clamp(len/3.0,.45,1.0),.015,.15);
    var grain=0.0;
    var parcel=vec4f(0);var dye=vec4f(0);var across=vec4f(0);
    for(var stage=0;stage<2;stage++){
      let moving=stage==1;
      let origin=select(r.start,r.pos,moving);
      let pad=i32(ceil(select(r.span*1.75,r.radius*1.28,moving)));
      let pitch=2*pad+1;
      let takeBead=len>1.0 && r.radius<9.0 && r.feed>4.0;
      let n=select(pitch*pitch,0,moving && !takeBead);
      for(var k=i32(lane);k<n;k+=i32(LANES)){
        let p=vec2i(origin)+vec2i(k%pitch,k/pitch)-pad;
        if(!inside(p)){continue;}
        let i=ix(p);
        if(!owns(i,j)){continue;}
        let c=readCell(i);
        if(c.w<=.04){continue;}
        let q=vec2f(p)+.5-origin;
        var take=0.0;var v=0.0;
        if(moving){
          let cap=bead(q,r.radius);
          if(cap<=0.0){continue;}
          let cross=dot(q,vec2f(dir.y,-dir.x));
          let tail=sat(.5-dot(q,dir)/(1.4*r.radius))*sat(r.radius-abs(cross)+.5);
          take=(c.w-.04)*cap/(cap+tail);
          v=cross/r.radius;
        }else{
          let t=pattern(p);
          let u=dot(q,r.axis)/r.span+.37;
          v=dot(q,vec2f(r.axis.y,-r.axis.x))/r.span;
          let neck=1.08-.28*u;
          let f=sat(1.32-.91*v*v/(neck*neck)-.97*u*u)*max(0.0,1.0-.31*t.z-.15*t.y);
          let bed=select(cfg.args.z*(.24+.09*t.x),.08,c.oil>.025);
          take=min(c.w,max(0.0,c.w-bed)*speed*f);
        }
        if(take<=0.0){continue;}
        let ink=max(0.0,c.m-c.bound)*(take/c.w);
        let moved=dyes(c)*(ink/max(c.m,1e-12));
        grain+=ink*f32((atomicLoad(&sites[i>>2u])>>((i&3u)*8u))&255u);
        let split=sat(.5+v*1.35);
        parcel+=vec4f(take,ink,take*split,ink*split);
        dye+=moved;
        across+=moved*split;
        storeCell(i,Cell(c.w-take,c.m-ink,c.r-moved.x,c.g-moved.y,c.b-moved.z,c.flakes-moved.w,c.bound,c.oil));
      }
      weights[lane]=parcel;
      storageBarrier();workgroupBarrier();
      if(stage==0 && lane==0u){
        var feed=0.0;for(var k=0u;k<LANES;k++){feed+=weights[k].x;}
        throat=feed;
      }
      workgroupBarrier();
    }
    grains[lane]=grain;
    colors[lane]=dye;splitDye[lane]=across;
    workgroupBarrier();
    if(lane==0u){
      grade=0.0;sums=vec4f(0);mixed=vec4f(0);splitMix=vec4f(0);
      for(var k=0u;k<LANES;k++){
        grade+=grains[k];sums+=weights[k];mixed+=colors[k];splitMix+=splitDye[k];
      }
    }
    workgroupBarrier();
    let scale=.94+.32*pattern(vec2i(r.start)).z+.14*pattern(vec2i(r.pos)).z;
    let core=.82*scale*sqrt(throat/max(len,3.0))+.79;
    let tip=clamp(slope.scale*clamp(core,1.65,7.5)*(1.0+2.18*soaked),1.1,30.0);
    let pad=max(r.radius,1.28*tip)+2.0;
    let end=r.pos+r.velocity;
    let corner=vec2i(floor(min(r.pos,end)-pad));
    let span=vec2i(ceil(max(r.pos,end)+pad))-corner+1;
    var normalization=vec2f(0);
    for(var stage=0;stage<2;stage++){
      var total=vec2f(0);
      for(var k=i32(lane);k<span.x*span.y;k+=i32(LANES)){
        let p=corner+vec2i(k%span.x,k/span.x);
        if(!inside(p)){continue;}
        let i=ix(p);
        if(!owns(i,j)){continue;}
        let q=vec2f(p)+.5-r.pos;
        var pair=profile(r,q,tip,soaked,throat,pattern(p));
        if(pair.x<=0.0){continue;}
        let c=readCell(i);
        if(c.bound<0.){continue;}
        pair*=max(.001,sat(2.0*(head-.79*c.oil)))/(1.0+.55*c.oil);
        if(stage==0){total+=pair;continue;}
        let v=pair/max(normalization,vec2f(1e-12));
        let fluid=sums.xy*v.y+sums.zw*(v.x-v.y);
        // A granular wash keeps its character as the bead crosses dry fibres.
        if(grade>0.0 && fluid.y>.0001 && c.oil<.025){
          let t=pattern(p);
          let well=sat(.21-.76*t.x-.16*t.w);
          let amount=u32(min(255.0,grade/max(sums.y,1e-8)*3.65*well*sat(fluid.y*11.0)));
          let shift=(i&3u)*8u;
          // reserve grants exclusive ownership of this byte. Adding only
          // its positive delta cannot carry into a neighbouring grain.
          let prior=(atomicLoad(&sites[i>>2u])>>shift)&255u;
          if(amount>prior){atomicAdd(&sites[i>>2u],(amount-prior)<<shift);}
        }
        let dyeIn=mixed*v.y+splitMix*(v.x-v.y);
        atomicStore(&flowing[i>>12u],u32(cfg.extra.z));
        storeCell(i,Cell(c.w+fluid.x,c.m+fluid.y,c.r+dyeIn.r,c.g+dyeIn.g,c.b+dyeIn.b,c.flakes+dyeIn.a,c.bound,c.oil));
      }
      weights[lane]=vec4f(total,0,0);
      workgroupBarrier();
      if(stage==0){
        for(var k=0u;k<LANES;k++){normalization+=weights[k].xy;}
      }
      workgroupBarrier();storageBarrier();
    }
    if(lane==0u){
      var next=r;next.pos=end;next.radius=tip;
      next.feed=select(0.0,throat,throat>3.0 && all(end>=vec2f(1)) && all(end<vec2f(cfg.size.xy)-1.0));
      let count=list.nodes[r.track];
      if(count<512u){
        list.paths[r.track*512u+count]=end;
        list.nodes[r.track]=count+1u;
      }else{next.feed=0.0;}
      list.runs[j]=next;
    }
}
