// One compact directory followed by contiguous typed-array payloads.
// The host never loops over pixels to quantize pigment or oil colour.
@group(0) @binding(5) var<storage,read> input:array<u32>;
@group(0) @binding(6) var<storage,read_write> oils:array<vec4u>;
@group(0) @binding(7) var<storage,read_write> sites:array<u32>;
@compute @workgroup_size(128)
fn upload(@builtin(global_invocation_id) id:vec3u){
  let j=id.y*6u;
  let q=id.x;
  let i=input[j]*4096u+q;
  let a=input[j+1u]+8u*q;
  let damp=input[j+2u];let traps=input[j+3u];
  if(input[j+1u]==0u){state[i]=Stored();}
  else{
    state[i]=Stored(bitcast<f32>(input[a]),bitcast<f32>(input[a+1u]),
      pack2x16float(bitcast<vec2f>(vec2u(input[a+2u],input[a+3u]))),
      pack2x16float(bitcast<vec2f>(vec2u(input[a+4u],input[a+5u]))),
      bitcast<f32>(input[a+6u]),bitcast<f32>(input[a+7u]));
  }
  moisture[i]=select(0.,bitcast<f32>(input[damp+q]),damp!=0u);
  if(q%4u==0u){sites[i/4u]=select(0u,input[traps+q/4u],traps!=0u);}
  let ink=input[j+4u];
  if(ink!=0u){
    let b=ink+4u*q;
    let body=input[j+5u];
    let code=select(0u,(input[body+q/2u]>>((q&1u)*16u))&65535u,body!=0u);
    let slot=tiles[2u*cfg.size.z*cfg.size.w+input[j]];
    oils[slot*4096u+q]=vec4u(
       pack2x16float(bitcast<vec2f>(vec2u(input[b],input[b+1u]))),
       pack2x16float(bitcast<vec2f>(vec2u(input[b+2u],input[b+3u]))),
       pack2x16float(vec2f(f32(code&127u),f32(code>>8u))*.01),code & 128u);
  }
}
