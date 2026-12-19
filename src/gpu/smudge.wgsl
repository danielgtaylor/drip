// Each drag translates by a whole number of pixels. Its source rectangle
// splits into disjoint chains ending at the two leading edges. Walk each
// chain backwards, so a deposit never becomes a source in this same step.
// Adjacent chains share no cells, even at tile seams or on a diagonal.
struct Pull {
  bounds:vec4i,
  shift:vec2i, shape:u32, heads:u32,
  tip:vec4f, // previous point, radius and pressure times strength
  dir:vec2f,
}
@group(0) @binding(10) var<uniform> pull:Pull;

fn weight(p:vec2i)->f32{
  let v=(vec2f(p)+.5-pull.tip.xy)/pull.tip.z;
  let along=dot(v,pull.dir);
  let cross=dot(v,vec2f(-pull.dir.y,pull.dir.x));
  let kind=pull.shape;
  let flat=kind==FLAT || kind==KNIFE;
  let d=select(footprint(kind,along,cross,dot(v,v)),max(cross*cross,along*along*3.),flat);
  if(d>=1.){return 0.;}
  let index=u32((cross*select(1.,.84,kind==FAN)+1.)*min(250.,pull.tip.z));
  let hair=hairs[index];
  var contact=.85+hair*.15;
  if(kind==KNIFE){contact=.42;}
  else if(kind==DRY || kind==FAN){contact=sat((hair-.22)*1.7);}
  return sat((1.-d)*1.8)*contact*pull.tip.w;
}

@compute @workgroup_size(64)
fn smudge(@builtin(global_invocation_id) id:vec3u){
  if(id.x>=pull.heads){return;}
  let lo=pull.bounds.xy;
  let hi=pull.bounds.zw;
  let size=hi-lo;
  let step=pull.shift;
  let strip=min(abs(step),size);
  let first=strip.x*size.y;
  var p=lo;
  let k=i32(id.x);
  if(k<first){
    p+=vec2i(k/size.y,k%size.y);
    if(step.x>0){p.x+=size.x-strip.x;}
  }else{
    // Exclude the corner already assigned to the vertical strip.
    let width=size.x-strip.x;
    p+=vec2i((k-first)%width,(k-first)/width);
    if(step.x<0){p.x+=strip.x;}
    if(step.y>0){p.y+=size.y-strip.y;}
  }
  var j=ix(p+step);
  var dest=readCell(j);
  var changed=false;
  while(all(p>=lo)&&all(p<hi)){
    let i=ix(p);
    var src=readCell(i);
    let amount=weight(p);
    let moving=src.bound>=0. && dest.bound>=0. && amount>0. && (src.w>0. || src.m>0.);
    if(moving){
      let bound=src.bound*amount*(.085+.63*sat(src.w*2.));
      let mass=(src.m-src.bound)*amount+bound;
      let ink=dyes(src)*select(0.,mass/max(src.m,1e-20),src.m>0.);
      let w=src.w*amount;
      dest.w+=w; dest.bound+=bound; dest.m+=mass;
      dest.r+=ink.x;dest.g+=ink.y;dest.b+=ink.z;dest.flakes+=ink.w;
      src.w-=w; src.bound-=bound; src.m-=mass;
      src.r-=ink.x;src.g-=ink.y;src.b-=ink.z;src.flakes-=ink.w;
    }
    if(moving || changed){storeCell(j,dest);}
    changed=moving;
    j=i;
    dest=src;
    p-=step;
  }
  if(changed){storeCell(j,dest);}
}
