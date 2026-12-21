// Moving round / flat oil brush and empty smudge over mobile paste.
// Each dab reads the last one's full precision material and held colour.
// Set ridges and limited-load strokes use the CPU.
struct Dab {
  sheet:vec4u,            // flat hair phase gradients, cols, rows
  region:vec4u,           // union of the drag and deposition bounds
  mark:vec4u,             // deposition bounds
  sweep:vec4u,            // drag bounds
  tip:vec4f,              // center, radius, pressure
  tangent:vec4f,          // tangent, curvature, splay
  drag:vec4f,             // drag center, half width, depth
  travel:vec4f,           // direction, force, curl
  brush:vec4f,            // load, body, stiffness, texture
  hairs:vec4f,            // count, reach, softness, irregularity
  pickup:vec4f,           // uptake, area, feed, uncapped bend
  grain:vec4f,            // tooth, deflection, drag relief, crest
  flags:vec4u,            // flat / round / smooth / empty bristles, finish, hair phase, lanes
  bands:vec4u,            // tuft count, mixing radius, texture offsets
  origin:vec4f,           // integer anchors for the fractional tip and drag centers
  atlas:vec4u,            // optional packet-local rectangle of tiles
  phase:vec4u,            // bristle index gradients, phase at anchor, mixed contact
  squeeze:vec4f,          // previous pressure and squared ratio of contact radii
}
struct Paste {
  dye:vec4f, lower:vec4f, h:f32, base:f32, finish:u32, under:u32
}
struct Tip {
  hair:array<f32,512>, profile:array<f32,1025>, tip:array<f32,1025>,
  fresh:array<vec4f,512>,
  slots:array<u32>
}
struct Mixture { dye:vec4f, prop:vec4f } // volume, stiffness, roughness, area
struct Reservoir {
  held:array<vec4f,512>,
  lane:array<Mixture,224>,
  head:array<atomic<u32>,512>
}
struct Receipt { dye:vec4f, mass:f32, next:u32, push:f32, water:f32 }
const MAX_AREA=262144u;
struct Stored { w:f32,m:f32,rg:u32,bf:u32,bound:f32,oil:f32 }

@group(0) @binding(0) var<uniform> d:Dab;
@group(0) @binding(1) var<storage,read_write> surface:array<Paste>;
@group(0) @binding(2) var<storage,read> grain:array<vec4f>;
@group(0) @binding(3) var<storage,read> brush:Tip;
@group(0) @binding(4) var<storage,read_write> live:Reservoir;
@group(0) @binding(5) var<storage,read_write> samples:array<Receipt>;
// Mirror the same half-precision finish that the real page.upload() shades.
@group(0) @binding(6) var<storage,read_write> film:array<Stored>;
@group(0) @binding(7) var<storage,read_write> oil:array<vec4u>;
@group(0) @binding(8) var<storage,read> tiles:array<u32>;

const TOUCHED=65536u;
const CHANGED=131072u;
fn sat(x:f32)->f32{return clamp(x,0.,1.);}
fn square(x:f32)->f32{return x*x;}
fn tex(p:vec2u)->u32{return (p.y & 511u)*512u+(p.x & 511u);}
fn tile(p:vec2u)->u32{return (p.y>>6u)*d.sheet.z+(p.x>>6u);}
fn pixel(p:vec2u)->u32{return (p.y & 63u)*64u+(p.x & 63u);}
fn ix(p:vec2u)->u32{
  if(d.atlas.z==0u){return brush.slots[tile(p)]*4096u+pixel(p);}
  let t=(p>>vec2u(6u))-d.atlas.xy;
  return (t.y*d.atlas.z+t.x)*4096u+pixel(p);
}
fn inside(p:vec2u,b:vec4u)->bool{return all(p>=b.xy)&&all(p<b.zw);}
fn strand(x:f32)->f32{
  let i=u32(x);
  return mix(brush.hair[i],brush.hair[i+1u],fract(x));
}
// Keep the fractional distance at the end of a Flat hair. Rounding
// (cross+1.5)*reach to f32 can turn an almost weightless first touch
// into a miss, changing which coat a later knife scrape will reveal.
fn fraction(p:vec2u,coeff:vec3u,i:u32)->f32{
  let delta=p-bitcast<vec2u>(vec2i(d.origin.xy));
  let phase=coeff.z+delta.x*coeff.x+delta.y*coeff.y;
  return f32(bitcast<i32>(phase-(i<<28u)))*(1./268435456.);
}
fn reachHair(p:vec2u,cross:f32)->f32{
  let i=u32(clamp((cross+1.5)*d.hairs.y,0.,508.));
  let t=sat(fraction(p,vec3u(d.sheet.xy,d.flags.z),i));
  return mix(brush.hair[i],brush.hair[i+1u],t);
}
fn profile(x:f32)->f32{
  let t=clamp(x,0.,1023.99);let i=u32(t);
  return mix(brush.profile[i],brush.profile[i+1u],fract(t));
}
fn touch(s:f32,force:f32,v:f32,tooth:f32)->f32{
  let t=min(1023.99,s*1024.); let i=u32(t);
  let lift=mix(brush.tip[i],brush.tip[i+1u],fract(t));
  return sat(.45+3.9*(force-lift)+1.24*(v-.5)+.68*tooth);
}
fn material(code:u32)->vec2f{return vec2f(f32(code & 127u),f32((code>>8u)&255u));}

// A loaded brush redistributes the exposed wet bed, leaving its own skin in place.
struct Contact { lane:f32, take:f32, give:f32 }
fn dragContact(p:vec2u,code:u32)->Contact{
  let r=vec2f(vec2i(p)-vec2i(d.origin.zw))+.5-d.drag.xy;
  let cross=dot(r,vec2f(-d.travel.y,d.travel.x))/d.drag.z;
  let along=dot(r,d.travel.xy)/d.drag.w;
  let roundTip=d.flags.x==1u;
  let isSmooth=d.flags.x==2u;
  let emptyTip=d.flags.x==3u;
  let roundness=select(select(.16,.45,roundTip),d.grain.w,isSmooth||emptyTip);
  let u=along*along+cross*cross*roundness;
  if(abs(cross)>=1.||u>=1.){return Contact();}
  let g=grain[tex(p)];
  let s=(cross+1.)*.5;
  var lane=s*f32(d.flags.w);
  let pos=(cross+1.)*d.drag.z*.68+2.+d.travel.w;
  var v=strand(pos);
  var weight=1.;
  if(emptyTip){
    let flex=1.6*g.y+.42*along;
    lane=clamp(lane+.5*flex,0.,f32(d.flags.w));
    let hair=strand(max(0.,pos+flex));
    v=.5+(hair-.5)*(.48+.32*g.y);
    weight=sat(.42+.49*d.tip.w+.65*(hair-.5));
  }else if(!isSmooth){
    weight=touch(s,d.tip.w,select(v,.5,roundTip),select(g.y,.16*g.y,roundTip));
  }
  let edge=sat((1.-cross*cross)*2.3);
  let pressure=edge*edge*(3.-2.*edge)*square(1.-u);
  let grip=min(.97,d.travel.z*(1.-f32(code & 127u)*.0023));
  let groove=max(.08,1.+d.grain.z*(v-.5)*1.52);
  let end=select(sat((1.-u)*3.1+v-.62+.16*g.y),1.,isSmooth);
  let give=weight*pressure*square(1.+select(1.22,.98,isSmooth)*along)*groove*(1.+.047*g.y+.038*g.w)*(.14+.86*end);
  return Contact(lane,pressure*grip*weight,give);
}

// One workgroup per transverse reservoir. Invert the tangent transform so each
// group visits only its narrow strip of the contact. Evaluate the same pixel
// on both receiving lanes rather than quantizing pigment into atomic integers.
var<workgroup> partial:array<Mixture,128>;
@compute @workgroup_size(128)
fn gather(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) id:u32){
  let k=group.x;
  if(k<4u){atomicStore(&live.head[k*128u+id],0u);}
  if(k>d.flags.w+1u){return;}
  var dye=vec4f(0);var prop=vec4f(0);
  let horiz=abs(d.travel.x)>=abs(d.travel.y);
  let axis=select(d.travel.yx,d.travel.xy,horiz);
  let center=select(d.drag.yx+d.origin.wz,d.drag.xy+d.origin.zw,horiz)-.5;
  let b=select(d.sweep.yxwz,d.sweep,horiz);
  let pitch=2.*d.drag.z/f32(d.flags.w);
  let offset=(f32(k)*pitch-d.drag.z)*select(-1.,1.,horiz);
  // Empty bristles flex sideways into neighbouring lanes.
  let delta=pitch/abs(axis.x)*select(1.,3.,d.flags.x==3u);
  for(var i=b.x+id;i<b.z;i+=128u){
    let line=center.y+(offset+(f32(i)-center.x)*axis.y)/axis.x;
    let lo=max(i32(b.y),i32(floor(line-delta)));
    let hi=min(i32(b.w),i32(ceil(line+delta))+1);
    for(var j=lo;j<hi;j++){
      let p=select(vec2u(u32(j),i),vec2u(i,u32(j)),horiz);
      let a=surface[ix(p)];
      let c=dragContact(p,a.finish);
      let w=max(0.,1.-abs(f32(k)-c.lane));
      if(w==0. || c.give==0.){continue;}
      let mobile=select(a.h,a.base,(a.finish & TOUCHED)!=0u);
      let old=min(mobile,a.base);
      let top=mobile-old;
      dye+=(a.dye*top+a.lower*old)*(c.take*w);
      prop+=vec4f(mobile,material(a.finish)*top+material(a.under)*old,0.)*(c.take*w);
      prop.w+=c.give*w;
    }
  }
  partial[id]=Mixture(dye,prop);
  for(var n=64u;n>0u;n>>=1u){
    workgroupBarrier();
    if(id<n){
      partial[id].dye+=partial[id+n].dye;
      partial[id].prop+=partial[id+n].prop;
    }
  }
  if(id==0u){
    let f=1./max(partial[0].prop.w,1e-30);
    live.lane[k]=Mixture(partial[0].dye*f,partial[0].prop*f);
  }
}

fn dragged(p:vec2u,source:Paste)->Paste{
  var a=source;
  let c=dragContact(p,a.finish);
  if(c.give==0.){return a;}
  let k=u32(c.lane);
  let f=fract(c.lane);
  let l=live.lane[k];let r=live.lane[k+1u];
  let incoming=mix(l.prop,r.prop,f)*c.give;
  let under=(a.finish & TOUCHED)!=0u;
  let mobile=select(a.h,a.base,under);
  if(mobile==0. && incoming.x==0.){return a;}
  let older=min(mobile,a.base);
  let kept=select(mobile-older,mobile,under)*(1.-c.take);
  let total=kept+incoming.x;
  if(total>0.){
    let pigment=(select(a.dye,a.lower,under)*kept+mix(l.dye,r.dye,f)*c.give)/total;
    let body=material(select(a.finish,a.under,under));
    let next=vec2u((body*kept+incoming.yz)/total+.5);
    let code=next.x|(next.y<<8u);
    if(under){a.lower=pigment;a.under=code;}
    else{a.dye=pigment;a.finish=code;}
  }
  a.base=select(older*(1.-c.take),total,under);
  a.h=select(a.h-mobile*c.take+incoming.x,a.h-mobile+total,under);
  a.finish|=CHANGED;
  return a;
}

// Match the production moving contacts in engine/brush.h. A receipt has
// exactly one writer. Traverse the lists only after the whole dab finishes.
fn deposit(p:vec2u, source:Paste, index:u32)->Paste{
  var a=source;
  let r=d.tip.z;
  let pressure=d.tip.w;
  let v=(vec2f(vec2i(p)-vec2i(d.origin.xy))+.5-d.tip.xy)/r;
  let cross=dot(v,vec2f(-d.tangent.y,d.tangent.x));
  let across=cross*cross;
  var along=dot(v,d.tangent.xy);
  let k=d.tangent.z;
  let skim=d.tangent.w;
  let roundTip=d.flags.x!=0u;
  var dist=dot(v,v);
  var trace=cross;
  var shift=0.;
  if(roundTip){
    if(dist>=1.45||abs(along)>.65){return a;}
    let chord=2.*cross-k*dist;
    trace=chord/(1.+sqrt(max(0.,1.-k*chord)));
    shift=.5*k*(trace*trace-dist);
    along+=(strand(sat(.5+.5*trace)*d.hairs.y)-.5)*(.33+.14*skim);
    dist=trace*trace+along*along*.55;
  }else{
    if(dist<1.76){along/=.76+.51*reachHair(p,cross);}
    shift=-.5*k*along*along;
    trace=cross+shift;
    dist=max(across,along*along*5.5);
  }
  let feather=along*along*select(7.5,7.8,roundTip);
  if(feather>=1.){return a;}
  let g=grain[tex(p)];
  let tooth=g.x*d.grain.x;
  let pool=g.y;
  dist+=d.hairs.w*(tooth*.58+pool*.74)*select(1.,.43,roundTip);
  if(dist>=1.){return a;}
  let s=sat(.5*trace+.5);
  let flex=.18*pool+.02*tooth+cross*(1.-pressure)*.72;
  // Resolve the fractional part before adding the integer index. Even
  // a small error at a boundary can give a pixel its neighbour's colour.
  let scale=d.hairs.x*.99;
  let anchor=i32(floor((cross+1.)*scale));
  var pos=fraction(p,d.phase.xyz,u32(anchor))+shift*scale;
  if(abs(trace)>=1.){pos=2.*s*scale-f32(anchor);}
  pos+=(.17*along+flex+.25)*1.98;
  let raw=anchor+i32(floor(pos));
  let j=u32(clamp(raw,0,510));
  var hair=mix(brush.hair[j],brush.hair[j+1u],select(fract(pos),0.,raw<0));
  if(roundTip){hair=strand(91.+s*d.hairs.y);}
  var weight=touch(s,pressure,select(hair,.5+.57*(hair-.5),roundTip),
    select((tooth+.42*pool)*(1.+skim),(tooth*.36+pool*.26)*(1.+.65*skim),roundTip));
  if(roundTip){weight+=(1.-weight)*sat((5.-r)/3.6);}
  if(weight==0.){return a;}
  var strength=(.22+.78*pressure)*sat((1.-dist)/d.hairs.z);
  if(d.squeeze.x>0.){
    let last=sat((1.-dist*d.squeeze.y)/d.hairs.z);
    strength=max(0.,strength-(.22+.78*d.squeeze.x)*last);
  }
  let section=profile(s*1024.+(pool*330.+d.grain.y*180.*(1.-across))/r*select(1.,.3,roundTip));
  let flank=select(abs(cross)+.046*pool+.016*tooth,abs(trace)+.007*pool+.002*tooth,roundTip);
  let lip=sat(1.-abs(flank-select(.855,.89,roundTip))*select(7.,12.,roundTip));
  var ridge=(.52+.48*section+.42*(hair-.5))*(.58+.42*weight)+.26*lip;
  if(roundTip){
    let interior=.84*(section-1.)+.21*(hair-.5);
    ridge=(1.+(interior+(.56+1.05*sat(.62-.9*k*trace))*lip)*d.grain.w)*(.54+.46*weight);
  }
  let cluster=grain[tex(p+d.bands.zw)].z;
  let broken=sat((flank-.72)*4.);
  let rough=d.brush.w*(.38+.62*d.brush.w+.55*broken)*select(1.,.58+.42*d.brush.w,roundTip);
  let crag=sat(.5+cluster*2.8)-.5+.51*cluster;
  let body=d.brush.y*ridge*max(.04,1.+select(.102,.036,roundTip)*(pool-.27*tooth)+rough*crag*.79);
  var chip=sat(1.-broken*(.2+.92*tooth+.75*pool-rough*crag)*select(1.,.46,roundTip));
  if(rough>.28){chip*=sat(1.9+rough*(cluster*3.25-.35));}
  chip*=weight*sat(1.+skim*select(tooth+.56*hair-.67,tooth*.32+.26*hair-.2,roundTip));
  let push=sat(square(1.-feather)*strength*chip*select(.72,.89,roundTip));
  let foot=select(sat((1.-flank+.015*tooth+(hair-.5)*.042)*max(5.,r*.27)),1.,roundTip);
  if(push==0.||foot==0.){return a;}
  if((a.finish & TOUCHED)==0u){
    a.base=a.h;
    a.lower=a.dye;
    a.under=a.finish & 65535u;
    if(a.base>.05){
      let mass=min(a.base,6.)*strength*chip;
      let last=atomicExchange(&live.head[j],index);
      samples[index]=Receipt(a.lower*mass,mass,last,0.,0.);
    }
  }
  let goal=a.base+body*foot*d.brush.z;
  let height=a.h+(goal-a.h)*push;
  let contact=sat((section-.43+.12*pool+.07*hair)*2.8)*1.65;
  let coverage=select(sat(push*contact*d.brush.x),1.,a.h<.005);
  a.dye=mix(a.dye,live.held[j],coverage);
  // push is positive. Decide whether a new skin covers the bed before
  // rounding the resulting height, as the CPU does in double precision.
  a.finish=select(a.finish,d.flags.y,goal>a.h)|TOUCHED|CHANGED;
  if(d.phase.w!=0u){samples[index].push=push;}
  a.h=height;
  return a;
}

@compute @workgroup_size(16,8)
fn paint(@builtin(global_invocation_id) id:vec3u){
  let p=d.region.xy+id.xy;
  if(any(p>=d.region.zw)){return;}
  let q=ix(p);
  var a=surface[q];
  let index=1u+id.y*(d.region.z-d.region.x)+id.x;
  let old=a.h;
  if(inside(p,d.sweep)){a=dragged(p,a);}
  let bed=a.h;
  if(d.phase.w!=0u){samples[index].push=0.;}
  if(inside(p,d.mark)){a=deposit(p,a,index);}
  surface[q]=a;
  let n=d.sheet.z*d.sheet.w;
  let slot=tiles[n+tile(p)];
  let o=tiles[2u*n+slot];
  if(d.phase.w!=0u){
    // The mixed pass follows both relief changes, including when the
    // moving bed exposes a stain before the fresh coat covers it again.
    samples[MAX_AREA+index]=Receipt(vec4f(old,bed,a.base,f32(q)),a.h,o*4096u+pixel(p),0.,0.);
  }
  film[slot*4096u+pixel(p)].oil=a.h;
  oil[o*4096u+pixel(p)]=vec4u(pack2x16float(a.dye.xy),pack2x16float(a.dye.zw),
                                pack2x16float(material(a.finish)*.01),a.finish & 128u);
}

// Mix the fresh supply with only those bristle bundles that just touched
// wet colour. The next gather clears the heads, never the held pigment.
@compute @workgroup_size(64)
fn feed(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if(i>=d.bands.x+4u){return;}
  var sum=vec4f(0);var mass=0.;
  for(var k=max(i,d.bands.y)-d.bands.y;k<=min(511u,i+d.bands.y);k++){
    var j=atomicLoad(&live.head[k]);
    while(j!=0u){
      let item=samples[j];
      mass+=item.mass;
      sum+=item.dye;
      j=item.next;
    }
  }
  let u=f32(i)*.14+.24*d.pickup.w;
  let h=u32(max(u,0.));
  let v=mix(brush.hair[h],brush.hair[h+1u],u-f32(h));
  let crown=brush.profile[min(1024u,i*1024u/d.bands.x)];
  let affinity=sat(.47+1.18*(v-.5)+1.1*(crown-1.)+.34*(brush.hair[i]-.5));
  let take=select(0.,min(.73,d.pickup.x*(.15+1.56*affinity)*mass/(mass+d.pickup.y)),mass>1e-8);
  let reload=d.pickup.z*(1.66-1.28*affinity)*(1.-take);
  let held=live.held[i];
  live.held[i]=held+take*(sum/max(mass,1e-8)-held)+reload*(brush.fresh[i]-held);
}
