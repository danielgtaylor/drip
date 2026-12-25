// A separate transparent surface, so the eyedropper, print and movie
// always read the untouched lighting pass. Match wetness() in paint.c.
@group(0) @binding(5) var<storage,read> finishes:array<vec4u>;
@fragment fn wetness(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let i=ix(vec2i(pos.xy));
  let w=state[i].w;
  let surface=sat(w*1.7);
  let pool=sat(w*.26);
  var a=.43*sat(moisture[i]+6.*w)+.19*surface+.16*pool;
  var rgb=vec3f(.41-.39*surface+.43*pool,.21+.43*surface+.35*pool,1.);
  // Match patternWetness in render.ts. Coordinates stay fixed to the paper.
  let x=u32(pos.x);
  let y=u32(pos.y);
  let delta=vec2f(vec2u(x,y)&vec2u(15u))-vec2f(7.5);
  var stripe=(x+y)&31u;
  var spots=w<.3;
  if(a*255.<29.5 && state[i].oil>0.){
    let key=tiles[2u*cfg.size.z*cfg.size.w+(i>>12u)];
    if(finishes[key*4096u+(i&4095u)].w!=0u){
      rgb=vec3f(1.,154./255.,32./255.);
      a=146./255.;
      stripe=(x-y)&31u;
      spots=false;
    }
  }
  if(select(stripe<8u, dot(delta,delta)<16., spots)) {
    let light=select(stripe<4u, delta.y<0., spots);
    rgb=select(vec3f(20.,31.,53.),vec3f(249.,252.,255.),light)/255.;
    a=min(220./255.,2.*a);
  }
  return vec4f(rgb*a,a);
}
