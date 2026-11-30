// Cached HDR volumetric impostor quad shader for distant nebulae.
// `impostor_tex` stores premultiplied radiative output: (emission.rgb, transmittance.a).

struct ImpostorDrawParams {
  view_proj: mat4x4f,
  // xyz: (nebula_center - camera) / radiusM; w: world-normalized half_span
  center_rel_span: vec4f,
  // xyz: card_right; w: array layer index
  card_right_layer: vec4f,
  // xyz: card_up; w: optical opacity scale in [0, 1]
  card_up_opacity: vec4f,
};

@group(0) @binding(0) var<uniform> params: ImpostorDrawParams;
@group(1) @binding(0) var impostor_tex: texture_2d_array<f32>;
@group(1) @binding(1) var impostor_sampler: sampler;

struct ImpostorOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_impostor(@builtin(vertex_index) vertex_index: u32) -> ImpostorOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let c = corners[vertex_index];
  let half_span = params.center_rel_span.w;
  let world_pos = params.center_rel_span.xyz
    + params.card_right_layer.xyz * (c.x * half_span)
    + params.card_up_opacity.xyz * (c.y * half_span);
  var out: ImpostorOut;
  out.position = params.view_proj * vec4f(world_pos, 1.0);
  out.uv = vec2f(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5);
  return out;
}

@fragment
fn fs_impostor(in: ImpostorOut) -> @location(0) vec4f {
  let layer = i32(round(params.card_right_layer.w));
  let tex = textureSampleLevel(impostor_tex, impostor_sampler, in.uv, layer, 0.0);
  let scale = clamp(params.card_up_opacity.w, 0.0, 1.0);
  if (scale <= 0.001) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let t_full = clamp(tex.a, 1e-4, 1.0);
  let t_s = pow(t_full, scale);
  let k = select(scale, (1.0 - t_s) / max(1.0 - t_full, 1e-5), t_full < 0.9995);
  return vec4f(max(tex.rgb * k, vec3f(0.0)), t_s);
}
