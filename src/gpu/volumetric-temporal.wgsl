// Volumetric Temporal Reprojection (TAA) resolve pass for adaptive HDR volumetric buffers.
// Blends current-frame jittered raymarch + splats against neighborhood-clamped reprojected history
// so 64-96 samples/frame converge smoothly to 400+ effective samples with minimal orbit ghosting.

struct VolTemporalParams {
  prev_view_proj: mat4x4f,
  // xyz: current camera right, w: tanHalfFovY
  curr_right_tan: vec4f,
  // xyz: current camera up, w: aspect
  curr_up_aspect: vec4f,
  // xyz: current camera forward, w: blendAlpha (0.15 steady .. 0.50 fast orbit)
  curr_fwd_alpha: vec4f,
  // xyz: (currCamPos - prevCamPos) / focalDistM, w: resetFlag (>= 0.5 resets history)
  reproj_delta_reset: vec4f,
};

@group(0) @binding(0) var curr_vol_tex: texture_2d<f32>;
@group(0) @binding(1) var prev_vol_tex: texture_2d<f32>;
@group(0) @binding(2) var vol_sampler: sampler;
@group(0) @binding(3) var<uniform> tparams: VolTemporalParams;

struct TemporalOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_vol_temporal(@builtin(vertex_index) vertex_index: u32) -> TemporalOut {
  var corners = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  let ndc = corners[vertex_index];
  var out: TemporalOut;
  out.position = vec4f(ndc, 0.0, 1.0);
  out.uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  return out;
}

@fragment
fn fs_vol_temporal_resolve(in: TemporalOut) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(curr_vol_tex, 0));
  let max_px = max(dims - vec2i(1), vec2i(0));
  let px = clamp(vec2i(in.position.xy), vec2i(0), max_px);
  let curr = textureLoad(curr_vol_tex, px, 0);

  if (tparams.reproj_delta_reset.w >= 0.5) {
    return vec4f(max(curr.rgb, vec3f(0.0)), clamp(curr.a, 0.0, 1.0));
  }

  let ndc = vec2f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
  let tan_half = tparams.curr_right_tan.w;
  let aspect = tparams.curr_up_aspect.w;
  let rd = normalize(
    tparams.curr_fwd_alpha.xyz
      + tparams.curr_right_tan.xyz * (ndc.x * tan_half * aspect)
      + tparams.curr_up_aspect.xyz * (ndc.y * tan_half),
  );
  let p_prev = rd + tparams.reproj_delta_reset.xyz;
  let prev_clip = tparams.prev_view_proj * vec4f(p_prev, 1.0);
  if (prev_clip.w <= 1e-5) {
    return vec4f(max(curr.rgb, vec3f(0.0)), clamp(curr.a, 0.0, 1.0));
  }
  let prev_ndc = prev_clip.xy / prev_clip.w;
  let prev_uv = vec2f(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  if (
    prev_uv.x <= 0.002 ||
    prev_uv.x >= 0.998 ||
    prev_uv.y <= 0.002 ||
    prev_uv.y >= 0.998
  ) {
    return vec4f(max(curr.rgb, vec3f(0.0)), clamp(curr.a, 0.0, 1.0));
  }

  var n_min = curr;
  var n_max = curr;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let sp = textureLoad(curr_vol_tex, clamp(px + vec2i(dx, dy), vec2i(0), max_px), 0);
      n_min = min(n_min, sp);
      n_max = max(n_max, sp);
    }
  }

  let prev = textureSampleLevel(prev_vol_tex, vol_sampler, prev_uv, 0.0);
  let prev_clamped = clamp(prev, n_min, n_max);
  let alpha = clamp(tparams.curr_fwd_alpha.w, 0.12, 1.0);
  let resolved = mix(prev_clamped, curr, alpha);
  return vec4f(max(resolved.rgb, vec3f(0.0)), clamp(resolved.a, 0.0, 1.0));
}
