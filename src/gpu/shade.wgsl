// Wet-over-oil case. Oil density and stiffness are static between brush
// edits. Dynamic fields can come straight from the simulation buffers.
struct Oil { color: vec4f, stiffness: f32, rough: f32 }
struct Rig { sky: array<vec4f,16384>, haze: array<vec4f,16384>, lut: array<f32,8192> }
struct Ray { point: vec4i, weight: vec4f }
@group(0) @binding(5) var<storage,read> oils: array<vec4u>;
// Optional pigment buried under, or between, two applications of oil.
struct Buried { stain:vec2u, inter:vec2u, mass:u32 }
@group(0) @binding(10) var<storage,read> buried:array<Buried>;
@group(0) @binding(6) var<storage,read> rig: Rig;
@group(0) @binding(7) var<storage,read_write> occlusion: array<f32>;
@group(0) @binding(8) var<uniform> rays: array<Ray,48>;
@group(0) @binding(9) var outputImage: texture_storage_2d<rgba8unorm,write>;

fn bed(p:vec2i) -> f32 {
  if (!inside(p)) {return 0.0;}
  return sample(p).oil;
}
fn water(p:vec2i) -> f32 {
  if (!inside(p)) {return 0.0;}
  return sample(p).w;
}
fn grad(p:vec2i,n:i32) -> vec2f {
  let x=vec2i(n,0); let y=x.yx;
  return vec2f(bed(p-x)-bed(p+x),bed(p-y)-bed(p+y));
}
fn trace(p:vec2i,h:f32,start:u32,end:u32) -> f32 {
  var mask=0.0;
  for(var k=start;k<end;k++){
    let tap=rays[k];
    let q=p+tap.point.xy;
    let z=mix(bed(q),bed(q+tap.point.zw),tap.weight.x);
    mask=max(mask,min((z-h-tap.weight.y)*tap.weight.z,tap.weight.w));
  }
  return mask;
}
// Full passes use the tile list with a zero offset. A brush update is
// one rectangular dispatch based at tile zero on the full live sheet.
fn lightingPixel(id:vec3u) -> vec2i {
  return pixel(id) + vec2i(cfg.extra.xw);
}
@compute @workgroup_size(8,8)
fn shadows(@builtin(global_invocation_id) id:vec3u) {
  let p=lightingPixel(id);
  if(!inside(p)){return;}
  let h=bed(p);
  let n=u32(cfg.extra.y);
  occlusion[ix(p)]=0.5*(trace(p,h,0u,n)+trace(p,h,n,u32(cfg.extra.z)));
}

fn transmit(c:vec3f) -> vec3f {
  let k=vec3u(clamp(c*1024.0,vec3f(0),vec3f(8191)));
  return vec3f(rig.lut[k.x],rig.lut[k.y],rig.lut[k.z]);
}

fn reflectRoom(rgb:vec3f,v:vec2f,n:vec2f,l:vec2f,t:vec4f,rim:f32,a:f32,power:f32,rough:f32)->vec3f{
  let ray=2.0*(1.0+dot(v,n))/(1.0+dot(n,n));
  let uv=clamp(63.5*(vec2f(1)+(ray*n-v)*(.68*inverseSqrt(1.0+dot(v,v)))+.61*l),vec2f(0),vec2f(126.999));
  let k=u32(uv.y)*128u+u32(uv.x);
  let f=fract(uv);
  let scene=mix(mix(rig.sky[k],rig.sky[k+1u],f.x),mix(rig.sky[k+128u],rig.sky[k+129u],f.x),f.y);
  let incident=mix(scene,rig.haze[k],rough).rgb;
  let tint=rgb-vec3f(1.0-a);
  let scatter=.96+.038*t.w+.05*t.y;
  let glint=a*(.023+.34*rim*rim);
  // Share the shoulder across channels, as in reflection4 in paint.c.
  let reflected=incident*(tint*scatter+glint);
  let peak=max(reflected.r,max(reflected.g,reflected.b));
  let over=max(0.,peak-.81*a);
  let excess=over*over/(peak*(over+.19*a)+.0001);
  let neutral=min(tint.r,min(tint.g,tint.b));
  let bleach=sat((.48+.92*neutral)*excess);
  let gain=(1.-excess)*(1.-bleach);
  return rgb+(reflected*gain+a*bleach-tint)*power;
}

struct Finish { cell:Cell, oil:Oil, stain:vec4f, damp:f32, mask:f32 }
fn material(p:vec2i)->Finish{
  let i=ix(p);
  var c=readCell(i);
  let oi=tiles[2u*cfg.size.z*cfg.size.w+(i>>12u)]*4096u+(i&4095u);
  var stain=vec4f(0);
  if(c.oil>0.0 && cfg.opt.z>0.0){
    let b=buried[oi];
    stain=vec4f(unpack2x16float(b.stain.x),unpack2x16float(b.stain.y));
    let dye=vec4f(unpack2x16float(b.inter.x),unpack2x16float(b.inter.y));
    let m=unpack2x16float(b.mass).x;
    c=Cell(c.w,c.m+m,c.r+dye.r,c.g+dye.g,c.b+dye.b,c.flakes+dye.a,c.bound+m,c.oil);
  }
  var oil=Oil(vec4f(0),0,0);
  if(c.oil>0.0){
    let o=oils[oi];
    let finish=unpack2x16float(o.z);
    oil=Oil(vec4f(unpack2x16float(o.x),unpack2x16float(o.y)),finish.x,finish.y);
  }
  // A sheet without oil binds a single value here.
  var mask=0.0;
  if(arrayLength(&occlusion)>1u){mask=occlusion[i];}
  return Finish(c,oil,stain,moisture[i],mask);
}

fn slopeAt(p:vec2i,f:vec2f,n:i32)->vec2f{
  let a=grad(p,n);
  if(all(f==vec2f(0))){return a;}
  let x=vec2i(1,0);let y=x.yx;
  return mix(mix(a,grad(p+x,n),f.x),mix(grad(p+y,n),grad(p+x+y,n),f.x),f.y);
}

fn filmSlope(p:vec2i)->vec2f{
  let x=vec2i(1,0); let y=x.yx;
  return vec2f(water(p-x)-water(p+x),water(p-y)-water(p+y));
}
fn curvature(p:vec2i)->vec3f{
  let x=vec2i(3,0); let y=x.yx;
  let west=bed(p-x);let east=bed(p+x);let north=bed(p-y);let south=bed(p+y);
  return vec3f(west-east,north-south,west+east+north+south);
}

fn patternAt(p:vec2i,f:vec2f)->vec4f{
  let a=pattern(p);
  if(all(f==vec2f(0))){return a;}
  let x=vec2i(1,0);let y=x.yx;
  return mix(mix(a,pattern(p+x),f.x),mix(pattern(p+y),pattern(p+x+y),f.x),f.y);
}

// Absorption and light scattered back by the aqueous film have
// different responses to concentration. Preserve both across a bead.
struct Ink { absorbed:vec4f, scattered:vec4f }
fn tint(c:Cell,grain:f32,coat:f32,damp:f32)->Ink{
  if(c.m<=0. && c.w+damp<=0.){return Ink();}
  let w=c.w;let m=c.m;let wet=sat(w*1.3);
  let mass=max(m,1.0); let suspended=sat((m-c.bound)/max(m,1e-12));
  var k=(1.0+.42*(1.0-1.0/mass))/mass;
  k*=(1.0+wet*.036-.29*suspended*sat(w*.42))*(1.0-.067*grain);
  k*=1.0+coat*((.96-.31*wet)*sat(1.0-m)+.08*sat(m));
  var rgb=transmit(k*dyes(c).rgb);
  var a=sat(1.0-min(rgb.x,min(rgb.y,rgb.z))+min(1.0,m)*.055);
  a+=(1.0-a)*(c.flakes/(m+.0001))*sat(m*1.8);
  let dark=(wet*.058+damp*.035)*(1.0+.27*grain)*(1.0-coat);
  a+=(1.0-a)*dark;
  rgb*=vec3f(1)-vec3f(.91,.55,.18)*dark;
  let scatter=(.82-.42*suspended*wet)*sat(m*1.7);
  return Ink(vec4f(1.-rgb,a),vec4f(rgb-(1.-a),a)*scatter);
}

// Lighting is evaluated in document coordinates at both display and print
// resolution. Changing pixel density cannot stretch the shadow or the rig.
fn illuminate(pos:vec2f,s:Finish,t:vec4f,oilSlope:vec2f,coat:f32,ink:Ink)->vec4f{
  let lo=vec2i(floor(pos)); let f=fract(pos);
  let c=s.cell;
  let w=c.w; let m=c.m; let h=c.oil;
  let l=cfg.args.xy; let gloss=cfg.args.z; let shadow=cfg.args.w;
  let depth=cfg.opt.x;
  let damp=s.damp;
  var shadeAmount=.69*shadow*s.mask;
  if (m<=.00001 && w+damp+h<=0.0){
    return vec4f(0,0,0,shadeAmount);
  }
  let grain=t.x*cfg.opt.y;
  var rgb=1.-ink.absorbed.rgb;
  var a=ink.absorbed.a;
  var metal=c.flakes/(m+.0001);
  let glaze=a*coat;
  let oil=s.oil;
  if(coat>0.0){
    let stain=s.stain;
    var support=vec3f(1);
    var body=coat;
    if(stain.x>0.0 && coat<1.0){
      let massBelow=max(1.0,stain.x);
      support=transmit(stain.yzw*(1.0+.42*(1.0-1.0/massBelow))*(1.0-.067*grain)/massBelow);
      body+=(1.0-coat)*sat(1.0-min(support.x,min(support.y,support.z))+min(1.0,stain.x)*.055);
    }
    rgb-=(vec3f(1)-mix(support,transmit(oil.color.rgb),coat))*(rgb-ink.scattered.rgb);
    metal=metal*a+(1.0-a*.91)*coat*(1.0-ink.scattered.a)*oil.color.w;
    a+=(1.0-a)*body;
  }
  var light=1.0; var spec=0.0; var sparkle=0.0;
  let Lz=sqrt(max(.003,1.0-dot(l,l)));
  let v=(.5*vec2f(cfg.size.xy)-pos)*(1.76/f32(max(cfg.size.x,cfg.size.y)));
  let halfVec=normalize(vec3f(l+v*.62,Lz+1.0));
  let film=sat((w-.16)*1.35);
  var n=vec2f(0);
  if(coat>0.0){n=oilSlope*depth;}
  if(film>0.0){
    let x=vec2i(1,0);let y=x.yx;
    var dw=filmSlope(lo);
    if(any(f!=vec2f(0))){
      dw=mix(mix(dw,filmSlope(lo+x),f.x),mix(filmSlope(lo+y),filmSlope(lo+x+y),f.x),f.y);
    }
    let wn=normalize(vec3f((n+dw*.48*(1.0+coat*(depth-1.0)))*(1.0+1.9*coat)/(1.0+.21*w),1));
    let dotH=sat(dot(wn,halfVec));let h2=dotH*dotH;let h8=h2*h2*h2*h2;
    let facing=dot(l,wn.xy);let rim=1.0-wn.z;let back=max(0.0,-facing);
    sparkle=gloss*film*(1.0-shadeAmount)*(.055*h8+(.18+.7*rim+.16*coat)*h8*h8*h8+.05*rim+.10*back*back);
    shadeAmount+=(1.0-shadeAmount)*film*shadow*(.11*coat+max(0.0,.40*rim+.34*facing));
  }
  if(coat>0.0||metal>0.0){
    let x=vec2i(1,0);let y=x.yx;
    n+=vec2f(patternAt(lo-x,f).x-patternAt(lo+x,f).x,patternAt(lo-y,f).x-patternAt(lo+y,f).x)*(.019+.031*metal);
    let normal=normalize(vec3f(n,1));
    let dotH=sat(dot(normal,halfVec));
    let h2=dotH*dotH;let h12=h2*h2*h2*h2*h2*h2;let h24=h12*h12;
    light+=shadow*coat*(1.0-film*.36)*(dot(vec3f(l,Lz),normal)-Lz)*.68;
    spec=gloss*coat*.81*h24*h12*(1.0-.89*metal);
    let rim=1.0-normal.z;
    if(coat>0.0){
      let matte=sat((oil.stiffness-.49)*1.92)*(1.0-metal);
      let fill=coat*rim*(1.0-film);
      shadeAmount*=1.0-.52*fill;
      light+=fill*shadow*sat(1.0-light)*.75;
      spec=spec*(1.0-.90*matte)+gloss*coat*matte*.19*h12;
      var neighbours=curvature(lo);
      if(any(f!=vec2f(0))){
        neighbours=mix(mix(neighbours,curvature(lo+x),f.x),mix(curvature(lo+y),curvature(lo+x+y),f.x),f.y);
      }
      let bowl=neighbours.z-4.0*h;
      // Reflect the lamp across a rounded crest. Match the wider normal
      // used by the CPU while keeping the underlying hair grooves sharp.
      let peak=sat((-bowl-1.25)*depth*.19);
      let shine=sat(dot(normalize(vec3f(neighbours.xy*depth*.15,1)),halfVec));
      let s4=shine*shine*shine*shine;
      let glint=sat(gloss*coat*(1.0-metal)*(1.0-.86*matte)*peak*s4*s4*(.52+.78*s4));
      spec+=(1.0-spec)*glint*(2.0-glint);
      let cavity=sat((bowl-.42)*depth*.12);
      shadeAmount+=(1.0-shadeAmount)*cavity*coat*shadow*(.21-.15*film);
      let chalk=sat((min(rgb.x,min(rgb.y,rgb.z))-.55)*2.7)*coat*(1.0-metal);
      let bounce=chalk*sat(h*.65)*(.23+.14*cavity);
      shadeAmount*=1.0-bounce;
      light+=bounce*sat(1.0-light);
    }
    if(metal>0.0 && gloss>0.0){
      var mn=n*.25;
      if(coat>0.0){mn+=slopeAt(lo,f,3)*depth*.04;}
      mn+=vec2f(.019*t.z+.013*t.y,.016*patternAt(lo+vec2i(217,137),f).z-.009*t.y);
      let rough=(1.0-coat)*.77+coat*oil.rough*.12;
      mn+=rough*vec2f(t.w*.23+grain*.11+.13*t.z,patternAt(lo+vec2i(71,13),f).w*.23);
      let fleck=sat(.45+t.w*.88-grain*.44-.26*t.y);
      let amount=sat(metal)*gloss*(1.0-rough*(.89-.42*fleck*fleck)-coat*oil.rough*.48);
      rgb=reflectRoom(rgb,v,mn,l,t,rim,a,amount,oil.rough*coat);
      spec+=amount*(.16*h24+.31*rim);
    }
    spec*=1.0-.95*glaze;
    light-=max(0.0,light-1.0)*glaze*.82;
    spec*=1.0-film*.78;
    light*=1.0-spec;
  }
  var alpha=a+(1.0-a)*shadeAmount;
  alpha+=(1.0-alpha)*sparkle;
  let norm=1.0/max(alpha,.00001);
  let weight=(1.0-sparkle)*(1.0-shadeAmount)*norm;
  let bias=(spec*a-light*(1.0-a))*weight+sparkle*norm;
  return vec4f(rgb*light*weight+vec3f(bias),alpha);
}

@compute @workgroup_size(8,8)
fn shade(@builtin(global_invocation_id) id:vec3u){
  // Light the whole sheet, a rectangle around a contact, or the tiles where
  // water moved. A full pass can share the uniforms of a smaller shadow pass.
  var q=id;
  if(cfg.opt.w==2.){q=listed(id);}
  var p=pixel(q);
  if(cfg.opt.w==1.){p=lightingPixel(id);}
  if(!inside(p)){return;}
  let s=material(p);
  var slope=vec2f(0);
  if(s.cell.oil>0.){slope=grad(p,1)*.48;}
  let coat=sat(s.cell.oil*2.6);
  let t=pattern(p);
  let ink=tint(s.cell,t.x*cfg.opt.y,coat,s.damp);
  textureStore(outputImage,p,illuminate(vec2f(p),s,t,slope,coat,ink));
}
