// Reconstruct the final film. Re-running flow on a finer grid would move
// the painting. The stock shares its coordinates with the paper under it.
// Export writes a linear strip. Zoom wraps the same samples around a
// viewport-sized texture so overlapping pixels survive a pan.
@group(0) @binding(12) var stock:texture_2d<f32>;
@group(0) @binding(13) var guide:texture_2d<f32>;
@group(0) @binding(14) var linear:sampler;

// Integrate the fine relief along a brush groove. Filtering in opposite
// directions makes this continuous where the orientation changes sign.
fn furrows(uv:vec2f,axis:vec2f)->vec2f{
  let coherence=length(axis);
  if(coherence<.14){return vec2f(0);}
  let direction=axis/coherence;
  let n=vec2f(sqrt(sat(.5+.5*direction.x)),select(-1.,1.,direction.y>=0.)*sqrt(sat(.5-.5*direction.x)));
  let step=vec2f(-n.y,n.x)*(.245/256.);
  var relief=vec2f(0);
  for(var i=-8;i<=8;i++){
    let xy=textureSampleLevel(stock,linear,uv+step*f32(i),0.).yz*2.-1.;
    relief+=xy*f32(9-abs(i));
  }
  return n*dot(n,relief)*(.024*coherence*smoothstep(.14,.68,coherence));
}
fn derivative(f:f32)->vec3f{
  return vec3f(f-.5,-2.*f,f+.5);
}

// A continuous quadratic B-spline. Unlike easing each cell separately,
// the gradient through a sample is determined by the surrounding cells.
fn weights(f:f32)->vec3f{
  return vec3f(.5*(.5-f)*(.5-f),.75-f*f,.5*(.5+f)*(.5+f));
}
fn edge(a:f32,offset:f32)->f32{
  return mix(a,smoothstep(.26,.74,a+offset*a*(1.-a)),.86);
}

@compute @workgroup_size(8,8)
fn proof(@builtin(global_invocation_id) id:vec3u){
  var spot=vec2i(id.xy+strip.origin);
  if(strip.first!=0u){
    let tile=tileAt(id.z);
    let scale=i32(strip.scale);
    let local=vec2i(id.xy)-margin*scale;
    let near=abs(2*local+1-64*scale)<vec2i((64+2*halo)*scale);
    if(!all(near)||handled(tile,local,64*scale)){return;}
    spot=tile.xy*scale+local;
  }
  if(any(spot<vec2i(strip.origin))||any(spot>=vec2i(strip.origin+strip.size))){return;}
  let xy=vec2u(spot);
  let point=(vec2f(xy)+.5)/f32(strip.scale)-.5;
  let hi=vec2i(cfg.size.xy)-1;
  let fine=textureLoad(stock,vec2i(xy%textureDimensions(stock)),0)*2.-1.;
  let tooth=cfg.opt.y;
  let p=clamp(point,vec2f(0),vec2f(hi));
  let g=textureSampleLevel(guide,linear,(p+.5)/vec2f(cfg.size.xy),0.);
  let uv=(vec2f(xy)+.5)/vec2f(textureDimensions(stock));
  let shift=patternAt(vec2i(floor(p*2.)),fract(p*2.));
  let clump=textureSampleLevel(stock,linear,uv*.53+vec2f(.137,.514),0.)*2.-1.;
  let floc=clump.w*.52+fine.w*.24-fine.x*.32;
  let warp=fine.yz*.22+shift.xy*.27+clump.yz*.28;
  let pos=clamp(p+warp*tooth*(1.-.73*g.w),vec2f(0),vec2f(hi));
  let center=vec2i(round(pos));
  let f=pos-vec2f(center);
  let wx=weights(f.x);let wy=weights(f.y);
  let dx=derivative(f.x);let dy=derivative(f.y);
  var slope=vec2f(0);var lip=vec2f(0);
  var waterMass=vec4f(0);
  var ink=Ink();var flakes=0.;
  var paste=vec4f(0);
  var surface=vec4f(0);
  var stain=vec4f(0);
  var stats=vec2f(0);var cov=Ink();var coat=0.;var oilMoment=0.;
  for(var y=0;y<3;y++){
    for(var x=0;x<3;x++){
      let samplePos=clamp(center+vec2i(x,y)-1,vec2i(0),hi);
      let a=material(samplePos);
      let k=wx[x]*wy[y];
      let c=a.cell;
      let gradient=vec2f(dx[x]*wy[y],dy[y]*wx[x]);
      slope-=c.oil*gradient;
      lip-=sat(c.oil*2.6)*gradient;
      waterMass+=k*vec4f(c.w,c.m,select(c.bound,c.m,c.bound<0.),c.oil);
      flakes+=k*c.flakes;
      if(c.m>0. || c.w+a.damp>0.){
        let stainInk=tint(c,pattern(samplePos).x*tooth,sat(c.oil*2.6),a.damp);
        ink.absorbed+=k*stainInk.absorbed;
        ink.scattered+=k*stainInk.scattered;
        let u=stainInk.absorbed.a;
        stats+=k*u*u*vec2f(1,u);
        cov.absorbed+=k*u*stainInk.absorbed;
        cov.scattered+=k*u*stainInk.scattered;
      }
      stain+=k*a.stain;
      // Empty space cannot contribute a colour to an oil ridge.
      let covered=k*sat(c.oil*2.6);
      coat+=covered;
      oilMoment+=covered*sat(c.oil*2.6);
      paste+=covered*a.oil.color;
      surface+=vec4f(covered*vec2f(a.oil.stiffness,a.oil.rough),k*vec2f(a.damp,a.mask));
    }
  }
  let inv=1./max(.000001,coat);
  let oil=Oil(paste*inv,surface.x*inv,surface.y*inv);
  let oilArea=sat(coat*coat/max(1e-16,oilMoment));
  let film=sat(coat*edge(oilArea,(-.44*fine.x+.23*clump.w)*tooth)/max(.000001,oilArea));
  // Fit two local opacity levels from the first three moments.
  // For their area q and separation d, variance is q(1-q)d² and
  // the third central moment is q(1-q)(1-2q)d³. This keeps a thin
  // stain distinct from bare oil instead of assuming the low is zero.
  let avg=ink.absorbed.a;
  let variance=max(0.,stats.x-avg*avg);
  let skew=stats.y-avg*(3.*variance+avg*avg);
  let separation=sqrt(skew*skew+4.*variance*variance*variance);
  let coverage=.5-.5*skew/max(1e-8,separation);
  let settled=sat(waterMass.z/max(.00001,waterMass.y));
  let dry=settled*(1.-.73*sat(waterMass.x));
  let breakup=floc*dry;
  let paperEdge=edge(coverage,(1.5*breakup-.65*fine.x)*tooth);
  let beadEdge=edge(coverage,(1.16*clump.w+.29*fine.w-.25*fine.x)*dry);
  let pigmentArea=mix(paperEdge,beadEdge,film);
  // Reweight the two populations with the same non-negative weights
  // for every channel. Fade the correction in low-contrast washes.
  let contrast=(pigmentArea-coverage)*separation/max(.000002,variance*variance);
  let gain=clamp(contrast,-1./max(.001,1.-avg),1./max(.001,avg));
  ink.absorbed+=gain*(cov.absorbed-avg*ink.absorbed);
  ink.scattered+=gain*(cov.scattered-avg*ink.scattered);

  // Deposited grains favour valleys. Native traps concentrate clusters
  // where the solver actually caught the pigment, even in a pale wash.
  let toothMark=tooth*(-.18*fine.x+.09*fine.w);
  let rim=coverage*(1.-coverage)*smoothstep(.36,.74,coverage)*smoothstep(.002,.06,variance);
  let traps=sat(3.*g.z);
  let paperGrain=toothMark*(.3+.7*dry)+breakup*(.092+.38*traps)+rim*dry*(1.06+breakup);
  let specks=breakup*(.215+.55*sqrt(variance));
  let granule=clamp(1.+mix(paperGrain,specks,film),.68,1.68);
  // Modulate the midtones without bleaching opaque dye or closing
  // pinholes. Scattering must follow the same pigment displacement.
  let change=ink.absorbed*(1.-ink.absorbed)*(granule-1.)*1.46;
  let scatter=sat(ink.scattered.a/max(.0001,ink.absorbed.a));
  ink.absorbed=saturate(ink.absorbed+change);
  ink.scattered=saturate(ink.scattered+vec4f(change.a-change.rgb,change.a)*scatter);
  let c=Cell(waterMass.x,waterMass.y,0.,0.,0.,flakes,waterMass.z,waterMass.w);
  let s=Finish(c,oil,stain,surface.z,surface.w);
  let t=patternAt(vec2i(floor(pos)),fract(pos))+fine*vec4f(.52,.19,.26,.5);
  var normal=vec2f(0);
  if(film>0.){
    // Differentiate the reconstructed height itself. The broader slope
    // carries the original bevel, especially on mirror-like ridges.
    let bevel=slopeAt(vec2i(floor(pos)),fract(pos),1)*.48;
    let strand=furrows(uv,(g.xy*255.-128.)/127.);
    let polish=oil.color.w*(1.-oil.rough);
    let rimLight=smoothstep(.2,.7,film)*(1.-smoothstep(.78,1.,film));
    let steep=smoothstep(.22,.9,length(slope));
    normal=mix(bevel,slope,.83-.62*polish*steep)+lip*rimLight*.38;
    normal-=(fine.yz*.078+strand*.36)*(.8+.45*oil.rough)*(1.-polish*(.39+.42*steep));
  }
  let dest=select(xy-strip.origin,xy%textureDimensions(outputImage),strip.wrap!=0u);
  textureStore(outputImage,vec2i(dest),illuminate(pos,s,t,normal,film,ink));
}
