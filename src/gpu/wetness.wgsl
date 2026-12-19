// A separate transparent surface, so the eyedropper, print and movie
// always read the untouched lighting pass. Match wetness() in paint.c.
@group(0) @binding(5) var<storage,read> finishes:array<vec4u>;
@fragment fn wetness(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let i=ix(vec2i(pos.xy));
  let w=state[i].w;
  let surface=sat(w*1.7);
  let pool=sat(w*.26);
  let a=.43*sat(moisture[i]+6.*w)+.19*surface+.16*pool;
  if(a*255.<29.5 && state[i].oil>0.){
    let key=tiles[2u*cfg.size.z*cfg.size.w+(i>>12u)];
    if(finishes[key*4096u+(i&4095u)].w!=0u){
      return vec4f(vec3f(1.,154./255.,32./255.)*(146./255.),146./255.);
    }
  }
  let rgb=vec3f(.41-.39*surface+.43*pool,.21+.43*surface+.35*pool,1.);
  return vec4f(rgb*a,a);
}
