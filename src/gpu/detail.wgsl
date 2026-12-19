// The paper and each visible layer share the same integer print origin.
// Paint is straight alpha, composited in layer order by the render pass.
struct Camera { origin:vec2u, scale:u32, opacity:f32, size:vec2u }
@group(0) @binding(0) var<uniform> view:Camera;
@group(0) @binding(1) var film:texture_2d<f32>;
@group(0) @binding(2) var base:texture_2d<f32>;
@group(0) @binding(3) var fibres:texture_2d<f32>;
@group(0) @binding(4) var linear:sampler;
@vertex fn vs(@builtin(vertex_index) id:u32)->@builtin(position) vec4f{
  let q=vec2u((id<<1u)&2u,id&2u);
  return vec4f(vec2f(q)*2.-1.,0.,1.);
}
@fragment fn paperLayer(@builtin(position) p:vec4f)->@location(0) vec4f {
  let xy=vec2u(p.xy)+view.origin;
  let point=clamp((vec2f(xy)+.5)/f32(view.scale),vec2f(.5),vec2f(view.size)-.5);
  let sheet=textureSampleLevel(base,linear,point/vec2f(textureDimensions(base)),0.).rgb;
  let grain=textureLoad(fibres,vec2i(xy%textureDimensions(fibres)),0).r-128./255.;
  return vec4f(saturate(sheet+grain),1.);
}
@fragment fn paintLayer(@builtin(position) p:vec4f)->@location(0) vec4f {
  let xy=vec2u(p.xy)+view.origin;
  let color=textureLoad(film,vec2i(xy%textureDimensions(film)),0);
  return vec4f(color.rgb,color.a*view.opacity);
}
