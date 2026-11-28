// Phase C1: Joint depth-aware bilateral upsample for the half-resolution HDR volumetric buffer.
// `vol_half_tex` stores premultiplied radiative output: (emission.rgb, transmittance.a).
// Blended onto `sceneHdrView` with `(src: one, dst: src-alpha)` => `Emission + Transmittance * Scene`.

struct VolUpsampleParams {
  // xy: fullWidth, fullHeight; zw: invFullWidth, invFullHeight
  full_size_inv: vec4f,
  // xy: halfWidth, halfHeight; z: nearPlane; w: depthWeightScale
  half_size_near: vec4f,
};

@group(0) @binding(0) var vol_half_tex: texture_2d<f32>;
@group(0) @binding(1) var scene_depth_tex: texture_depth_2d;
@group(0) @binding(2) var<uniform> params: VolUpsampleParams;

struct UpsampleOut {
  @builtin(position) position: vec4f,
};

@vertex
fn vs_bilateral_upsample(@builtin(vertex_index) vertex_index: u32) -> UpsampleOut {
  var corners = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  var out: UpsampleOut;
  out.position = vec4f(corners[vertex_index], 0.0, 1.0);
  return out;
}

fn rev_z_linear(z_rev: f32, near_plane: f32) -> f32 {
  return select(1e9, near_plane / z_rev, z_rev > 1e-6);
}

fn load_vol_max_depth(vol_px: vec2i, inv_scale: vec2f, full_max: vec2i) -> f32 {
  let base = vec2i(floor((vec2f(vol_px) + vec2f(0.5)) * inv_scale - vec2f(0.5)));
  let p00 = clamp(base, vec2i(0), full_max);
  let p10 = clamp(base + vec2i(1, 0), vec2i(0), full_max);
  let p01 = clamp(base + vec2i(0, 1), vec2i(0), full_max);
  let p11 = clamp(base + vec2i(1, 1), vec2i(0), full_max);
  let d00 = textureLoad(scene_depth_tex, p00, 0);
  let d10 = textureLoad(scene_depth_tex, p10, 0);
  let d01 = textureLoad(scene_depth_tex, p01, 0);
  let d11 = textureLoad(scene_depth_tex, p11, 0);
  return max(max(d00, d10), max(d01, d11));
}

fn depth_bilateral_weight(d_full: f32, z_full: f32, z_half: f32, near_plane: f32) -> f32 {
  let sky_full = z_full <= 1e-6;
  let sky_half = z_half <= 1e-6;
  if (sky_full && sky_half) {
    return 1.0;
  }
  if (sky_full != sky_half) {
    return 0.0002;
  }
  let d_half = rev_z_linear(z_half, near_plane);
  let rel = abs(d_full - d_half) / max(min(d_full, d_half) * 0.045, 1e-4);
  return exp(-min(rel, 24.0));
}

@fragment
fn fs_bilateral_upsample(in: UpsampleOut) -> @location(0) vec4f {
  let full_size = vec2i(params.full_size_inv.xy);
  let full_max = max(full_size - vec2i(1), vec2i(0));
  let half_size = vec2i(params.half_size_near.xy);
  let half_max = max(half_size - vec2i(1), vec2i(0));
  let near_plane = params.half_size_near.z;

  let full_px = clamp(vec2i(in.position.xy), vec2i(0), full_max);

  // Fast 1:1 exact composite when volumetric target is native full resolution (zero blur).
  if (full_size.x == half_size.x && full_size.y == half_size.y) {
    let exact = textureLoad(vol_half_tex, full_px, 0);
    return vec4f(max(exact.rgb, vec3f(0.0)), clamp(exact.a, 0.0, 1.0));
  }

  let z_full = textureLoad(scene_depth_tex, full_px, 0);
  let d_full = rev_z_linear(z_full, near_plane);

  let scale = vec2f(half_size) * params.full_size_inv.zw;
  let inv_scale = vec2f(full_size) / max(vec2f(half_size), vec2f(1.0));
  let half_coord = (vec2f(full_px) + vec2f(0.5)) * scale - vec2f(0.5);
  let h0 = vec2i(floor(half_coord));
  let f = clamp(half_coord - vec2f(h0), vec2f(0.0), vec2f(1.0));

  let h00 = clamp(h0, vec2i(0), half_max);
  let h10 = clamp(h0 + vec2i(1, 0), vec2i(0), half_max);
  let h01 = clamp(h0 + vec2i(0, 1), vec2i(0), half_max);
  let h11 = clamp(h0 + vec2i(1, 1), vec2i(0), half_max);

  let c00 = textureLoad(vol_half_tex, h00, 0);
  let c10 = textureLoad(vol_half_tex, h10, 0);
  let c01 = textureLoad(vol_half_tex, h01, 0);
  let c11 = textureLoad(vol_half_tex, h11, 0);

  let b00 = (1.0 - f.x) * (1.0 - f.y);
  let b10 = f.x * (1.0 - f.y);
  let b01 = (1.0 - f.x) * f.y;
  let b11 = f.x * f.y;

  let w00 = b00 * depth_bilateral_weight(d_full, z_full, load_vol_max_depth(h00, inv_scale, full_max), near_plane);
  let w10 = b10 * depth_bilateral_weight(d_full, z_full, load_vol_max_depth(h10, inv_scale, full_max), near_plane);
  let w01 = b01 * depth_bilateral_weight(d_full, z_full, load_vol_max_depth(h01, inv_scale, full_max), near_plane);
  let w11 = b11 * depth_bilateral_weight(d_full, z_full, load_vol_max_depth(h11, inv_scale, full_max), near_plane);

  let w_sum = w00 + w10 + w01 + w11;
  var blended = vec4f(0.0, 0.0, 0.0, 1.0);
  if (w_sum > 1e-6) {
    blended = (c00 * w00 + c10 * w10 + c01 * w01 + c11 * w11) / w_sum;
  } else {
    blended = c00 * b00 + c10 * b10 + c01 * b01 + c11 * b11;
  }

  return vec4f(max(blended.rgb, vec3f(0.0)), clamp(blended.a, 0.0, 1.0));
}
