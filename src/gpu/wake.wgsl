// Appended to oil.wgsl for moving oil over a wash. Two ordered dispatches
// per dab. Only free pigment rides with the water. Bound colour can move
// between the surface, the paper and the gap between coats (oil.ts).
struct LayerDye { mass:f32, r:f32, g:f32, b:f32, metal:f32 }
struct Hidden { stain:vec2u, inter:vec2u, mass:u32 }
@group(0) @binding(9) var<storage,read_write> damp:array<f32>;
@group(0) @binding(10) var<storage,read_write> layers:array<LayerDye>;
@group(0) @binding(11) var<storage,read_write> hidden:array<Hidden>;
@group(0) @binding(12) var<storage,read_write> heads:array<atomic<u32>>;

struct Wash { dye:vec4f, mass:f32, fixed:f32 }
fn pigment(v:LayerDye)->vec4f{return vec4f(v.r,v.g,v.b,v.metal);}
fn coat(m:f32,c:vec4f)->LayerDye{return LayerDye(m,c.x,c.y,c.z,c.w);}
fn unpackWash(c:Stored)->Wash{
  return Wash(vec4f(unpack2x16float(c.rg),unpack2x16float(c.bf)),c.m,c.bound);
}
fn storeWash(i:u32,w:Wash,water:f32){
  film[i]=Stored(water,w.mass,pack2x16float(w.dye.xy),pack2x16float(w.dye.zw),w.fixed,film[i].oil);
}
fn cover(w:Wash,j:u32,old:f32,h:f32,base:f32,seal:bool)->Wash{
  var a=w;
  if(seal && h>.025 && a.fixed>0. && a.mass>0. && (old<=.025 || (h>old && base>.025))){
    let k=select(j+4096u,j,old<=.025);
    let keep=layers[k];
    let portion=a.dye*min(1.,a.fixed/a.mass);
    layers[k]=coat(keep.mass+a.fixed,pigment(keep)+portion);
    a.mass=max(0.,a.mass-a.fixed);
    a.dye-=portion;
    a.fixed=0.;
  }
  if(h<=base+.0001){
    let under=layers[j+4096u];
    a.mass+=under.mass;a.fixed+=under.mass;a.dye+=pigment(under);
    layers[j+4096u]=LayerDye();
  }
  if(h<=.025){
    let under=layers[j];
    a.mass+=under.mass;a.fixed+=under.mass;a.dye+=pigment(under);
    layers[j]=LayerDye();
  }
  return a;
}
fn dense(p:vec2u)->u32{return (tile(p)+1u)*4096u+pixel(p);}
fn weight(f:vec2f,k:u32)->f32{
  return select(1.-f.x,f.x,(k&1u)>0u)*select(1.-f.y,f.y,k>=2u);
}
fn corner(k:u32)->vec2u{return vec2u(k&1u,k>>1u);}

// Reuse pickup records after feed(). Four indices in the second record
// link each source into its four destination lists. Each destination is
// summed by one invocation in the next pass, with no float atomics.
@compute @workgroup_size(16,8)
fn displace(@builtin(global_invocation_id) id:vec3u){
  let p=d.region.xy+id.xy;
  if(any(p>=d.region.zw)){return;}
  let k=1u+id.y*(d.region.z-d.region.x)+id.x;
  let r=samples[k+MAX_AREA];
  let push=samples[k].push;
  samples[k].water=0.;
  let old=r.dye.x;
  let bed=r.dye.y;
  let base=r.dye.z;
  let h=r.mass;
  if(push<=0. && old==bed){return;}
  let q=u32(r.dye.w);
  let j=(q>>12u)*8192u+(q&4095u);
  let i=dense(p);
  let c=film[i];
  var w=unpackWash(c);
  if(old!=bed){w=cover(w,j,old,bed,base,c.w<=0.);}
  var fraction=push*sat(h*2.8);
  if(c.w>0. && fraction>0.){
    fraction*=min(1.,(1.1+h)/c.w);
    let m=max(0.,w.mass-w.fixed)*fraction;
    let dye=w.dye*(m/max(w.mass,1e-12));
    w.mass-=m;w.dye-=dye;
    let pos=vec2f(vec2i(p)-vec2i(d.origin.xy))+.5-d.tip.xy;
    let normal=vec2f(-d.tangent.y,d.tangent.x);
    let cross=dot(pos,normal)/d.tip.z;
    let side=select(.93,-.93,cross<0.)-.59*cross;
    let cluster=select(0.,grain[tex(p+d.bands.zw)].z,d.brush.w>0.);
    let reach=d.tip.z*(1.+.08*grain[tex(p)].y+.046*cluster);
    let to=clamp(vec2f(p)+reach*(.22*d.tangent.xy+side*normal),vec2f(0),vec2f(d.atlas.xy-1u));
    let xy=vec2u(to);
    let f=fract(to);
    samples[k]=Receipt(dye,m,xy.x|(xy.y<<16u),f.x,c.w*fraction);
    samples[k+MAX_AREA].water=f.y;
    var links=vec4f(0.);
    for(var n=0u;n<4u;n++){
      if(weight(f,n)>0. && c.w*fraction>0.){
        links[n]=f32(atomicExchange(&heads[dense(xy+corner(n))],(k<<2u)|n));
      }
    }
    samples[k+MAX_AREA].dye=links;
  }
  damp[i]*=1.-fraction;
  if(push>0.){w=cover(w,j,bed,h,base,true);}
  storeWash(i,w,c.w*(1.-fraction));
  let stain=layers[j];
  let inter=layers[j+4096u];
  let show=sat(1.-(h-base)*3.3);
  let col=pigment(inter)*show;
  hidden[r.next]=Hidden(
    vec2u(pack2x16float(vec2f(stain.mass,stain.r)),pack2x16float(vec2f(stain.g,stain.b))),
    vec2u(pack2x16float(col.xy),pack2x16float(col.zw)),pack2x16float(vec2f(inter.mass*show,0.)));
}

@compute @workgroup_size(16,8)
fn settle(@builtin(global_invocation_id) id:vec3u){
  if(any(d.region.xy+id.xy>=d.region.zw)){return;}
  let k=1u+id.y*(d.region.z-d.region.x)+id.x;
  let a=samples[k];
  if(a.water<=0.){return;}
  let xy=vec2u(a.next&65535u,a.next>>16u);
  let f=vec2f(a.push,samples[k+MAX_AREA].water);
  for(var n=0u;n<4u;n++){
    // Only the first contributor drains the list and resets the head.
    if(weight(f,n)<=0. || samples[k+MAX_AREA].dye[n]!=0.){continue;}
    let i=dense(xy+corner(n));
    var link=atomicExchange(&heads[i],0u);
    var w=unpackWash(film[i]);
    var water=film[i].w;
    while(link!=0u){
      let index=link>>2u;
      let which=link&3u;
      let v=samples[index];
      let amount=weight(vec2f(v.push,samples[index+MAX_AREA].water),which);
      water+=v.water*amount;
      w.mass+=v.mass*amount;
      w.dye+=v.dye*amount;
      link=u32(samples[index+MAX_AREA].dye[which]);
    }
    storeWash(i,w,water);
    // Displaced pigment may land beyond every oil tile visited by the
    // tip. dense() is one-based, leaving its sentinel available here.
    atomicStore(&heads[(i>>12u)-1u],1u);
  }
}
