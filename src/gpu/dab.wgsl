// Batch contacts per pen sample. Each pixel owns all
// dabs in chronological order. A packed grain byte is shared with three
// neighbours, so use disjoint atomic masks when replacing the byte.
struct Dab {
  pose:vec4f, force:vec4f, shape:vec4f, paint:vec4f, ink:vec4f, flags:vec4f,
}
struct Pen {
  refill:vec4f, held:array<vec4f,16>, tip:array<vec4f,16>,
  pigment:array<vec4f,1024>, coverage:array<f32,1024>,
  origin:vec2i, n:u32, bands:u32, marks:array<Dab>
}
@group(0) @binding(5) var<storage,read_write> grains:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read_write> pen:Pen;
@group(0) @binding(7) var<storage,read> hairs:array<f32>;
@group(0) @binding(8) var<storage,read> fibres:array<f32>;
fn fibre(p:vec2i)->f32{return fibres[((u32(p.y)&511u)<<9u)|(u32(p.x)&511u)];}

// Shared with wash smudges. The contact axes rotate with the stroke.
const ROUND=0u;
const MOP=1u;
const FLAT=2u;
const FILBERT=3u;
const FAN=4u;
const DRY=5u;
const KNIFE=6u;
const RIGGER=7u;
// Return new and previous coverage. Measure the liner's edge in pixels,
// including when the entire width of the stroke is just one hair.
fn coverage(kind:u32,b:Dab,d:f32)->vec2f{
  var e=clamp((vec2f(1)-d*vec2f(1,b.force.z))/b.shape.y,vec2f(0),vec2f(1));
  if(kind==RIGGER){
    let r=b.pose.z;
    e=clamp(vec2f(r,r*inverseSqrt(max(1.,b.force.z)))+(.5-r*sqrt(d)),vec2f(0),vec2f(1));
  }
  return vec2f(e.x,select(0.,e.y,b.force.y>0.));
}
fn footprint(kind:u32,along:f32,cross:f32,r2:f32)->f32{
  let side=cross*cross;
  let depth=along*along;
  if(kind==FLAT){return max(side,depth*5.5);}
  if(kind==FILBERT){return side+depth*3.2;}
  if(kind==DRY){return side+depth*2.;}
  if(kind==FAN){
    let bend=along+side*.36;
    return side*.72+bend*bend*6.5;
  }
  return r2;
}
fn strand(b:Dab,u:f32,along:f32,pool:f32)->f32{
  let v=clamp((u*b.shape.z+.17*along+.09*pool+.25)*1.98,0.0,510.99);
  return mix(hairs[u32(v)],hairs[u32(v)+1u],fract(v));
}
fn valley(p:vec2i,th:f32,t:vec4f)->f32{
  return -th*.42-fibre(p)*.14-t.w*.105+fibre(p+vec2i(39,23))*.11-t.z*.13;
}
fn sparseContact(kind:u32,b:Dab,p:vec2i,c:Cell,t:vec4f,tuft:f32,d:f32)->f32{
  let th=t.x*b.shape.w;
  if(kind==DRY && c.oil<=.025){
    let crest=-valley(p,th,t)+b.shape.w*(.18*fibre(p)+.09*t.z);
    let reach=.57*b.force.w+.34*b.paint.x+.065-.19*b.shape.w;
    return sat((reach+crest+.91*(tuft-.5)+.34*sat(c.w)-.11*d)*2.8)*(.2+tuft);
  }
  return sat((tuft-select(.44,.39,kind==FAN)+th*.11)*3.);
}

@group(0) @binding(11) var<storage,read_write> wind:array<u32>;
@compute @workgroup_size(8,8)
fn nozzle(@builtin(global_invocation_id) id:vec3u){
  let p=pen.origin+vec2i(id.xy);
  if(!inside(p)){return;}
  let i=ix(p);
  if(state[i].w==0. && moisture[i]==0.){return;}
  let t=pattern(p);
  for(var k=pen.n;k>0u;k--){
    let b=pen.marks[k-1u];
    let q=(vec2f(p)+.5-b.pose.xy)/b.pose.z;
    let d=dot(q,q)+b.shape.x*(t.x*b.shape.w*.58+t.z*.74);
    if(d>=1.){continue;}
    let force=sat((1.-d)*3.)*b.force.w*b.flags.w;
    let dir=select(vec2f(b.pose.w,b.force.x)*.76,q*1.65,b.flags.x>0.);
    wind[i]=pack2x16float(dir*force);
    break;
  }
}
@compute @workgroup_size(128)
fn dryPaper(@builtin(global_invocation_id) id:vec3u){
  let i=(id.y+1u)*4096u+id.x;
  if(state[i].bound<0.){return;}
  state[i].w=0.;
  state[i].bound=state[i].m;
  moisture[i]=0.;
}

// Only the strongest contact in a pass counts. Keep this between pointer
// packets, including a stationary squeeze or a turn back across the mark.
@group(0) @binding(9) var<storage,read_write> strongest:array<f32>;
@compute @workgroup_size(8,8)
fn blot(@builtin(global_invocation_id) id:vec3u){
  let p=pen.origin+vec2i(id.xy);
  if(!inside(p)){return;}
  let i=ix(p);
  var c=readCell(i);
  if(c.bound<0.){return;}
  var damp=moisture[i];
  let t=pattern(p);
  let pores=f32((atomicLoad(&grains[i>>2u])>>((i&3u)*8u))&255u)/255.;
  let start=strongest[i];
  var prior=start;
  for(var k=0u;k<pen.n;k++){
    let b=pen.marks[k];
    let q=(vec2f(p)+.5-b.pose.xy)/b.pose.z;
    let d=dot(q,q)+b.shape.x*(t.x*b.shape.w*.58+t.z*.74);
    if(d>=1.){continue;}
    let dry=b.flags.z!=0.;
    let press=b.force.w*b.flags.w*select(pow(sat(1.-d),.72),sat((1.-d)*3.),dry);
    if(press<=prior){continue;}
    let take=(press-prior)/max(1e-6,1.-prior);
    if(b.flags.z==2.){
      c.m*=1.-take;c.bound*=1.-take;
      c.r*=1.-take;c.g*=1.-take;c.b*=1.-take;c.flakes*=1.-take;
      damp*=1.-take;
    }else if(dry){
      c.bound=min(c.m,c.bound+(c.m-c.bound)*take);
      damp*=1.-take;
    }else{
      let wet=sat(c.w*1.2+damp);
      let release=select((.51+.32*wet)*(1.-.76*pores),.85,c.oil>.025);
      let bound=c.bound*(1.-press*release)/(1.-prior*release);
      if(c.m>0.){
        let keep=(bound+(c.m-c.bound)*(1.-take))/c.m;
        c.m*=keep;c.r*=keep;c.g*=keep;c.b*=keep;c.flakes*=keep;
        c.bound=min(bound,c.m);
      }
      damp*=1.-.34*take;
    }
    c.w*=1.-take;
    prior=press;
  }
  if(prior>start){
    strongest[i]=prior;
    moisture[i]=damp;
    storeCell(i,c);
  }
}

// Dirty tips sample the wet film before the packet lands. A small brush
// visits individual pixels. Large brushes take a stratified sample across
// the leading hairs, keeping the cost independent of the brush diameter.
var<workgroup> collected:array<vec4f,256>;
var<workgroup> weights:array<vec2f,256>;
@compute @workgroup_size(16,16)
fn pickup(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) id:vec3u,
          @builtin(local_invocation_index) lane:u32){
  let b=pen.marks[group.x];
  let kind=u32(b.flags.y);
  let stride=max(1.0,b.pose.z*.14);
  let dir=vec2f(b.pose.w,b.force.x);
  let normal=vec2f(-dir.y,dir.x);
  // A single column can land entirely between the teeth of a Fan.
  // Subdivide the band and follow its curved contact instead.
  let count=select(1u,4u,kind>=FLAT);
  var total=vec2f(0);
  var pigment=vec4f(0);
  for(var j=0u;j<count;j++){
    var offset=(vec2f(id.xy)-7.5)*stride;
    if(pen.bands>1u){
      let across=(f32(id.x)+(f32(j)+.5)/f32(count)-8.)/8.;
      let x=select(across,across/.84,kind==FAN);
      var y=(f32(id.y)-7.5)/8.;
      if(kind==FAN){y=y*.46-x*x*.36;}
      if(kind==DRY){y*=.78;}
      if(kind==FLAT){y*=.48;}
      if(kind==FILBERT){y*=.64;}
      offset=dir*(y*b.pose.z)+normal*(x*b.pose.z);
    }
    let p=vec2i(floor(b.pose.xy+offset));
    let q=(vec2f(p)+.5-b.pose.xy)/b.pose.z;
    let along=dot(q,vec2f(b.pose.w,b.force.x));
    let first=b.flags.x!=0.0;
    var amount=0.0;var take=0.0;var ink=vec4f(0);
    if(inside(p)&&(first||along>0.0)){
      let t=pattern(p);
      let cross=dot(q,vec2f(-b.force.x,b.pose.w));
      let d=footprint(kind,along,cross,dot(q,q))+b.shape.x*(t.x*b.shape.w*.58+t.z*.74);
      let contact=coverage(kind,b,d);
      let previous=(.22+.78*b.force.y)*contact.y;
      amount=max(0.0,(.22+.78*b.force.w)*contact.x-previous)*select(along*along,1.0,first);
      let i=ix(p);
      let c=readCell(i);
      if(kind>=FLAT){
        let tuft=strand(b,sat(.5+cross*select(.5,.42,kind==FAN)),along,t.z);
        if(kind==DRY || kind==FAN){amount*=sparseContact(kind,b,p,c,t,tuft,d);}
        else{amount*=1.+(tuft-.54)*select(.85-.48*b.paint.x,.18,first);}
      }
      if(c.bound<0.){amount=0.;}
      else if(c.m>.0001){
        let loose=max(0.0,c.m-c.bound)*sat(c.w*2.0);
        let lift=b.paint.x*(.035+.26*moisture[i]);
        take=amount*sat((loose+lift*c.bound)*1.65);
        ink=dyes(c)*(take/c.m);
      }
    }
    total+=vec2f(amount,take);
    pigment+=ink;
  }
  collected[lane]=pigment;
  weights[lane]=total;
  workgroupBarrier();
  if(lane<16u){
    for(var i=lane+16u;i<256u;i+=16u){
      collected[lane]+=collected[i];weights[lane]+=weights[i];
    }
  }
  workgroupBarrier();
  if(pen.bands>1u&&lane<16u){
    let left=max(1u,lane)-1u;
    let right=min(lane+1u,15u);
    let share=.08+.2*b.paint.x;
    let w=weights[lane]+share*(weights[left]+weights[right]);
    let stain=collected[lane]+share*(collected[left]+collected[right]);
    let j=group.x*16u+lane;
    pen.pigment[j]=stain/max(w.y,1e-10);
    pen.coverage[j]=select(-1.0,w.y/max(w.x,1e-10),w.x>0.0);
  }else if(lane==0u){
    for(var i=1u;i<16u;i++){
      collected[0]+=collected[i];weights[0]+=weights[i];
    }
    let w=weights[0];
    pen.marks[group.x].ink=collected[0]/max(w.y,1e-10);
    pen.marks[group.x].flags.w=select(-1.0,w.y/max(w.x,1e-10),w.x>0.0);
  }
}

// Only the reservoir depends on the previous dab. Resolve that short
// sequence in order, then shade the whole footprint in parallel.
@compute @workgroup_size(16)
fn reload(@builtin(local_invocation_index) lane:u32){
  if(lane>=pen.bands){return;}
  var held=pen.held[lane];
  for(var k=0u;k<pen.n;k++){
    let b=pen.marks[k];
    var ink=b.ink;
    var coverage=b.flags.w;
    if(pen.bands>1u){
      let j=k*16u+lane;
      ink=pen.pigment[j];
      coverage=pen.coverage[j];
      pen.pigment[j]=held;
    }else{
      pen.marks[k].ink=held;
    }
    if(coverage<0.0){continue;}
    let rate=select(.04+.055*b.paint.y,0.0,b.flags.x!=0.0);
    let base=mix(held,pen.refill,rate);
    let diff=(ink-base)*coverage;
    pen.tip[lane]=base+.78*diff;
    held=base+.24*diff;
    pen.tip[lane].w=sat(pen.tip[lane].w);
    held.w=sat(held.w);
  }
  pen.held[lane]=held;
}

@compute @workgroup_size(8,8)
fn mark(@builtin(global_invocation_id) id:vec3u){
  let p=pen.origin+vec2i(id.xy);
  if(!inside(p)){return;}
  let i=ix(p);let t=pattern(p);
  var c=readCell(i);
  if(c.bound<0.){return;}
  var grain=-1.0;
  var changed=false;
  for(var k=0u;k<pen.n;k++){
    let b=pen.marks[k];
    let q=(vec2f(p)+.5-b.pose.xy)/b.pose.z;
    let th=t.x*b.shape.w;
    let dir=vec2f(b.pose.w,b.force.x);
    let along=dot(q,dir);
    let cross=dot(q,vec2f(-dir.y,dir.x));
    let kind=u32(b.flags.y);
    let d=footprint(kind,along,cross,dot(q,q))+b.shape.x*(th*.58+t.z*.74);
    if(d>=1.0 && kind!=RIGGER){continue;}
    if(b.flags.z>0.0){
      let previous=select(0.0,sat(1.0-(d*b.force.z)*(d*b.force.z))*b.force.y,b.force.y>0.0);
      let contact=max(0.0,(1.0-d*d)*b.force.w-previous);
      let drop=contact*select(.55,1.56,b.flags.x>0.0)*(.5+b.paint.x)*(1.0+.12*t.z-.16*th);
      let damp=select(moisture[i],0.0,c.oil>.025);
      let trapped=f32((atomicLoad(&grains[i>>2u])>>((i&3u)*8u))&255u)/255.0;
      let lift=(.22*contact+.74*damp*drop/(drop+.21))*(1.0-.74*trapped);
      c.bound*=1.0-lift/(1.0+1.5*c.w);
      c.w=min(9.0,c.w+drop);
      changed=true;
      continue;
    }
    let u=sat(select(.5,.42,kind==FAN)*cross+.5);
    let tuft=strand(b,u,along,t.z);
    let first=b.flags.x!=0.0;
    let wash=kind==MOP;
    let water=b.paint.x;
    let sparse=kind==FAN || kind==DRY;
    var hairsMix=1.0+(tuft-.54)*select(.85-.48*water,.18,first);
    if(sparse){
      hairsMix=sparseContact(kind,b,p,c,t,tuft,d);
      if(hairsMix<=0.){continue;}
    }
    let edges=coverage(kind,b,d);
    let edge=edges.x;
    if(kind==RIGGER && edge<=0.){continue;}
    let lastEdge=edges.y;
    let pressed=(.22+.78*b.force.y)*lastEdge;
    let strength=max(0.0,(.22+.78*b.force.w)*edge-pressed);
    let saturated=sat(c.w*.52);
    let site=sat((valley(p,th,t)+.58*b.paint.w-.38)*1.92);
    grain=b.paint.z*(1.0-.32*saturated)*site*(.6+.4*site);
    let mottling=1.0+grain*.48-b.paint.z*b.paint.w*.17;
    let load=b.paint.y;
    let amount=strength*hairsMix*select(.138,.79,first)*select(1.,1.8,kind==FLAT||kind==FAN);
    let contact=select(0.,water*min(2.0,1.0/max(edge,.001)-1.0),kind==ROUND||kind==FLAT);
    let correction=select(0.,pressed*hairsMix*.79*(contact-water*min(2.0,1.0/max(.001,lastEdge)-1.0)),kind==ROUND);
    let pigment=max(0.0,amount*(1.0+.6*contact)+.6*correction)*select(1.,1.+2.*sat(1.6-b.pose.z),kind==RIGGER);
    let delta=pigment*load*(1.65-water*.51)*select(1.0,.65,wash)*mottling;
    var dye=b.ink;
    if(pen.bands>1u){
      let pos=clamp(u*16.-.5,0.,15.);
      let j=k*16u;
      dye=mix(pen.pigment[j+u32(pos)],pen.pigment[j+min(15u,u32(pos)+1u)],fract(pos));
    }
    let ink=delta*dye;
    c.m+=delta;c.r+=ink.x;c.g+=ink.y;c.b+=ink.z;c.flakes+=ink.w;
    let film=max(0.0,amount*(1.0+contact)+correction)*water*select(2.15,3.55,wash)*select(1.,.25,sparse)*(.78+.34*load);
    c.w=min(9.0,c.w+film);
    c.bound=c.bound*max(0.0,1.0-film*.29)+delta*select((1.0-water*(.971-.3*grain))*(1.0-.77*saturated),.003,c.oil>.025&&water>0.0);
  }
  if(changed||grain>=0.0){storeCell(i,c);}
  if(grain>=0.0){
    let shift=(i&3u)*8u;
    atomicAnd(&grains[i>>2u],~(255u<<shift));
    atomicOr(&grains[i>>2u],u32(grain*255.0+.5)<<shift);
  }
}
