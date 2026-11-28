// Procedural continuous galaxy-body, extinction dust-lane & intergalactic object shader.
//
// Accumulated into the shared `rgba16float` HDR target before `galaxy.wgsl`'s linear HDR
// composite:
//   - `fs_body`: additive luminous continuum evaluated via exact 3D shifted-ray geometry (no
//     sheared cards, no equator flip, true 3D bulge/ellipsoid/slab perspective).
//   - `fs_dust`: premultiplied optical extinction filaments drawn *after* the 60k disc stars on
//     instance 0 so dark dust lanes naturally absorb both gas glow and starlight behind them.
//
// Expects `noise.wgsl` (`fbm`, `fbm2`, `fbm_rot`, `fbm_ridged`, `fbm_ridged2`, `value_noise`).

struct Galaxy {
  view_proj: mat4x4f,
  camera_right: vec4f,
  camera_up: vec4f,
  frame_info: vec4f,
  disc_centre_radius: vec4f,
  disc_normal_spin: vec4f,
  fg_clip: vec4f,
};

@group(0) @binding(0) var<uniform> galaxy: Galaxy;
@group(1) @binding(0) var<uniform> sky_params: SkyParams;
@group(2) @binding(0) var noise_lut: texture_3d<f32>;
@group(2) @binding(1) var noise_sampler: sampler;

struct BodyOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  // x: kind code (0..8), y: armCount, z: spiralPitch, w: brightness
  @location(1) meta_a: vec4f,
  // x: barStrength, y: bulgeRadius, z: armSpread, w: armNoise
  @location(2) shape_a: vec4f,
  // x: dustOpacity, y: emissionOpacity, z: hiiDensity, w: seedSalt
  @location(3) shape_b: vec4f,
  // rgb: core color, a: edge_on view weight (0 = face-on, 1 = edge-on)
  @location(4) core_col: vec4f,
  // rgb: arm color, a: 1.0 if outside home galaxy (subject to Milky Way dust extinction)
  @location(5) arm_col: vec4f,
  @location(6) world_pos: vec3f,
  // Shifted ray origin in fixed galaxy-local radius units (xz = disc plane, y = normal axis).
  @location(7) p0_g: vec3f,
  // xyz: unnormalized ray direction in galaxy-local frame, w: d / R.
  @location(8) ray_g: vec4f,
};

@vertex
fn vs_body(
  @builtin(vertex_index) vertex_index: u32,
  @location(0) center_kind: vec4f,
  @location(1) axis_u_arms: vec4f,
  @location(2) axis_v_pitch: vec4f,
  @location(3) shape_a: vec4f,
  @location(4) shape_b: vec4f,
  @location(5) core_col: vec4f,
  @location(6) arm_col: vec4f,
) -> BodyOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[vertex_index];
  let kind = i32(round(center_kind.w));
  let is_home = arm_col.a < 0.0;
  let radius_units = max(abs(arm_col.a), 1e-6);
  let outside_t = select(1.0, 0.0, is_home);

  var uv = corner * 1.60;
  var world = vec3f(0.0);
  var edge_on = 0.0;
  var p0_g = vec3f(uv.x, 0.0, uv.y);
  var ray_g = vec4f(0.0, -1.0, 0.0, 100.0);

  if (kind >= 6) {
    // Compact intergalactic point anomalies (rogue star / black hole / megastructure) face the camera cleanly.
    world = center_kind.xyz + (galaxy.camera_right.xyz * uv.x + galaxy.camera_up.xyz * uv.y) * radius_units;
  } else {
    // Fixed 3D galaxy-local frame: (u_hat, n_hat, v_hat).
    let u_hat = axis_u_arms.xyz / radius_units;
    let raw_v = axis_v_pitch.xyz / radius_units;
    let raw_n = cross(u_hat, raw_v);
    let n_len = length(raw_n);
    let n_hat = select(vec3f(0.0, 1.0, 0.0), raw_n / max(n_len, 1e-6), n_len > 1e-6);
    let v_hat = normalize(select(vec3f(0.0, 0.0, 1.0), raw_v - u_hat * dot(raw_v, u_hat), length(raw_v) > 1e-6));

    let c_len = length(center_kind.xyz);
    let d_over_R = max(c_len / radius_units, 1e-4);
    let view_dir = select(vec3f(0.0, 0.0, 1.0), -center_kind.xyz / max(c_len, 1e-6), c_len > 1e-6);
    edge_on = 1.0 - abs(dot(view_dir, n_hat));
    uv = vec2f(d_over_R, 0.0);

    if (d_over_R < 2.2) {
      // Very close / interior view: full-viewport front quad to prevent clipping or corner cutoffs.
      let fwd_dist = max(0.05 * radius_units, c_len * 0.25);
      let cam_fwd = sky_params.cam_forward.xyz;
      world = cam_fwd * fwd_dist
        + (galaxy.camera_right.xyz * (corner.x * 2.4) + galaxy.camera_up.xyz * (corner.y * 2.4)) * fwd_dist;
      let rel_c = world - center_kind.xyz;
      p0_g = vec3f(dot(rel_c, u_hat), dot(rel_c, n_hat), dot(rel_c, v_hat)) / radius_units;
      let dir_w = world / max(fwd_dist, 1e-6);
      let plane_dist_R = fwd_dist / radius_units;
      ray_g = vec4f(dot(dir_w, u_hat), dot(dir_w, n_hat), dot(dir_w, v_hat), plane_dist_R);
    } else {
      // Shifted camera-facing bounding quad: subtract `center` analytically via O(1) offset `q_off / R`
      // so there is zero float32 cancellation even for galaxies at 100+ Mpc.
      let sin_a = min(1.60 / d_over_R, 0.92);
      let half_span = 1.60 / sqrt(max(1.0 - sin_a * sin_a, 0.15));
      let q_uv = corner * half_span;
      let q_off = (galaxy.camera_right.xyz * q_uv.x + galaxy.camera_up.xyz * q_uv.y) * radius_units;
      world = center_kind.xyz + q_off;

      p0_g = vec3f(dot(q_off, u_hat), dot(q_off, n_hat), dot(q_off, v_hat)) / radius_units;
      let c_hat = -view_dir;
      let c_hat_g = vec3f(dot(c_hat, u_hat), dot(c_hat, n_hat), dot(c_hat, v_hat));
      ray_g = vec4f(c_hat_g + p0_g / d_over_R, d_over_R);
    }
  }

  var out: BodyOut;
  out.position = galaxy.view_proj * vec4f(world, 1.0);
  out.uv = uv;
  out.meta_a = vec4f(center_kind.w, axis_u_arms.w, axis_v_pitch.w, shape_b.z);
  out.shape_a = shape_a;
  out.shape_b = vec4f(shape_b.x, shape_b.y, core_col.a, shape_b.w);
  out.core_col = vec4f(core_col.rgb, edge_on);
  out.arm_col = vec4f(arm_col.rgb, outside_t);
  out.world_pos = world;
  out.p0_g = p0_g;
  out.ray_g = ray_g;
  return out;
}

fn body_ign(frag_xy: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(frag_xy, vec2f(0.06711056, 0.00583715))));
}

fn salt_offset(salt: f32) -> vec3f {
  return vec3f(fract(salt * 0.1731), fract(salt * 0.3179), fract(salt * 0.6183));
}

fn eval_bar_factor(p_uv: vec2f, r: f32, bar_strength: f32) -> f32 {
  let bar_uv = vec2f(
    p_uv.x / (0.28 + bar_strength * 0.24),
    p_uv.y / (0.075 + (1.0 - bar_strength) * 0.065),
  );
  return bar_strength * exp(-dot(bar_uv, bar_uv) * 2.4) * smoothstep(0.56, 0.12, r);
}

fn ray_ellipsoid_bounds(p0_e: vec3f, rd_e: vec3f, d_over_R: f32, r_max: f32) -> vec2f {
  let a = max(dot(rd_e, rd_e), 1e-6);
  let b = dot(p0_e, rd_e);
  let c = dot(p0_e, p0_e) - r_max * r_max;
  let disc = b * b - a * c;
  if (disc <= 0.0) {
    return vec2f(0.0, -1.0);
  }
  let h = sqrt(disc);
  let s0 = max(-d_over_R, (-b - h) / a);
  let s1 = (-b + h) / a;
  return vec2f(s0, s1);
}

struct SlabHit {
  hit: f32,
  p: vec3f,
  s_in: f32,
  s_out: f32,
};

// Intersect shifted ray p(s) = p0 + rd * s (s > -d_over_R) with 3D galactic slab (|y| <= disc_h, length(xz) <= 1.58).
fn intersect_galaxy_slab(p0: vec3f, rd: vec3f, d_over_R: f32, disc_h: f32) -> SlabHit {
  let s_min_eye = -d_over_R;
  var s_in = s_min_eye;
  var s_out = 1e6;

  if (abs(rd.y) > 1e-4) {
    let s0 = (-disc_h - p0.y) / rd.y;
    let s1 = (disc_h - p0.y) / rd.y;
    s_in = max(s_in, min(s0, s1));
    s_out = min(s_out, max(s0, s1));
  } else if (abs(p0.y) > disc_h) {
    return SlabHit(0.0, vec3f(0.0), 0.0, 0.0);
  }

  let a = dot(rd.xz, rd.xz);
  let b = dot(p0.xz, rd.xz);
  let c = dot(p0.xz, p0.xz) - 1.58 * 1.58;
  if (a > 1e-6) {
    let disc = b * b - a * c;
    if (disc < 0.0) {
      return SlabHit(0.0, vec3f(0.0), 0.0, 0.0);
    }
    let sd = sqrt(disc);
    s_in = max(s_in, (-b - sd) / a);
    s_out = min(s_out, (-b + sd) / a);
  } else if (c > 0.0) {
    return SlabHit(0.0, vec3f(0.0), 0.0, 0.0);
  }

  if (s_out <= s_in) {
    return SlabHit(0.0, vec3f(0.0), 0.0, 0.0);
  }

  var s_mid = 0.5 * (s_in + s_out);
  if (abs(rd.y) > 1e-4) {
    s_mid = clamp(-p0.y / rd.y, s_in, s_out);
  } else if (a > 1e-6) {
    s_mid = clamp(-b / a, s_in, s_out);
  }
  return SlabHit(1.0, p0 + rd * s_mid, s_in, s_out);
}

struct SpiralFrame {
  p_uv: vec2f,
  flow_uv: vec2f,
  phase: f32,
  major_boost: f32,
  bar_factor: f32,
};

fn rotate_home_uv(uv: vec2f, is_home: bool) -> vec2f {
  let spin = galaxy.disc_normal_spin.w;
  if (!is_home || spin == 0.0) {
    return uv;
  }
  let omega_p = spin * 0.28;
  let a = omega_p * galaxy.frame_info.w;
  let ca = cos(a);
  let sa = sin(a);
  return vec2f(uv.x * ca - uv.y * sa, uv.x * sa + uv.y * ca);
}

// Shared rigid-pattern Lin-Shu density-wave + spiral streamline coordinates for `fs_body` and `fs_dust`.
fn eval_spiral_frame(
  uv: vec2f,
  r: f32,
  arms: f32,
  pitch: f32,
  bar_strength: f32,
  arm_noise: f32,
  salt: f32,
  is_far: bool,
  is_home: bool,
) -> SpiralFrame {
  let p_uv = rotate_home_uv(uv, is_home);

  let theta = atan2(p_uv.y, p_uv.x);
  let log_r = log(max(r, 0.045));
  let warp_n = select(fbm_rot(p_uv * 3.1, salt), fbm2(p_uv * 3.1, salt), is_far);
  let wave = 0.12 * sin(r * 10.5 + theta * 2.0);
  let warp = (warp_n - 0.5) * (0.55 + arm_noise * 1.95) + wave;

  let base_phase = theta - log_r * pitch;
  let phase = base_phase * arms + warp;

  // Major/minor arm modulation for 4-arm barred spirals: two primary arms anchored at bar ends.
  var major_boost = 1.0;
  if (arms > 3.5 && bar_strength > 0.30) {
    let pair = 0.5 + 0.5 * cos(base_phase * 2.0);
    major_boost = mix(0.62, 1.24, pair);
  }

  // Spiral-sheared 2*pi-periodic Cartesian coordinates (eliminates the atan2 +/-pi seam).
  let spiral_a = theta - log_r * pitch * 0.65;
  let flow_uv = vec2f(cos(spiral_a), sin(spiral_a)) * (0.45 + r * 2.2) + vec2f(log_r * 0.55, -log_r * 0.35);

  // Elongated galactic bar along local X with soft peanut/boxy ends seeding the primary arms.
  let bar_factor = eval_bar_factor(p_uv, r, bar_strength);

  return SpiralFrame(p_uv, flow_uv, phase, major_boost, bar_factor);
}

@fragment
fn fs_body(in: BodyOut) -> @location(0) vec4f {
  let kind = i32(round(in.meta_a.x));
  // Compute screen-space derivatives in uniform control flow before any discard or branch.
  let ray_len = max(length(in.ray_g.xyz), 1e-6);
  let rd_g = in.ray_g.xyz / ray_len;
  let eye_dist_R = ray_len * in.ray_g.w;
  let true_d_over_R = max(in.uv.x, 1e-4);
  let px_uv = length(fwidth(in.uv));
  let px_3d = length(fwidth(rd_g)) * true_d_over_R;
  let px_scale = select(px_3d, px_uv, kind >= 6);
  let far_blend = smoothstep(0.035, 0.095, px_scale);
  let is_far = px_scale > 0.095;

  let d_over_R = eye_dist_R;
  let arms = max(1.0, in.meta_a.y);
  let pitch = in.meta_a.z;
  let brightness = in.meta_a.w;

  let bar_strength = in.shape_a.x;
  let bulge_r = max(0.08, in.shape_a.y);
  let arm_spread = max(0.18, in.shape_a.z);
  let arm_noise = in.shape_a.w;

  let dust_opacity = in.shape_b.x;
  let emission_opacity = in.shape_b.y;
  let hii_density = in.shape_b.z;
  let salt = in.shape_b.w;

  let core_col = in.core_col.rgb;
  let edge_on = in.core_col.a;
  let arm_col = in.arm_col.rgb;
  let is_home = in.arm_col.a < 0.5;
  let mid_col = mix(core_col, arm_col, 0.42);

  var rgb = vec3f(0.0);
  var silhouette = 1.0;

  if (kind == 0 || kind == 1) {
    // 3D Spiral & Barred-Spiral (symmetric oblate bulge + volumetric 3D raymarched disc/dust + far fallback).
    let b_rx = max(0.10, bulge_r * 0.88);
    let b_ry = max(0.058, bulge_r * 0.48);
    let inv_ba = vec3f(1.0 / b_rx, 1.0 / b_ry, 1.0 / b_rx);
    let p_bs = in.p0_g * inv_ba;
    let d_bs = rd_g * inv_ba;
    let s_raw = -dot(p_bs, d_bs) / max(dot(d_bs, d_bs), 1e-6);
    let s_bulge = max(-d_over_R, s_raw);
    let r_bulge_3d = length(p_bs + d_bs * s_bulge);
    let bulge_fwd = smoothstep(-d_over_R - 0.55, -d_over_R + 0.05, s_raw);

    let sersic_bulge = exp(-pow(r_bulge_3d * 1.15, 0.78)) * 1.38;
    let nuclear_core = exp(-r_bulge_3d * 9.5) * 1.12;
    let bulge = (sersic_bulge + nuclear_core) * bulge_fwd;

    let star_cloud_tint = mix(vec3f(0.86, 0.91, 0.98), arm_col, 0.55);
    let ob_col = mix(arm_col, vec3f(0.94, 0.97, 1.0), 0.58);
    let hii_col = vec3f(0.96, 0.25, 0.48);

    // Volumetric 3D raymarch for resolved spirals; fast analytic slab only when distant (`is_far`).
    var vol_rgb = vec3f(0.0);
    var vol_hit = 0.0;
    if (!is_far) {
      let slab_h = mix(0.115, 0.160, clamp(bulge_r, 0.0, 0.5));
      let slab = intersect_galaxy_slab(in.p0_g, rd_g, d_over_R, slab_h);
      if (slab.hit > 0.5) {
        vol_hit = 1.0;
        let span = max(slab.s_out - slab.s_in, 1e-4);
        let steps = 12;
        let ds = span / f32(steps);
        let jitter = body_ign(in.position.xy);
        let ds_emit = ds * mix(3.20, 1.28, smoothstep(0.32, 0.90, edge_on));
        let salt_off = salt_offset(salt);
        let is_4bar = arms > 3.5 && bar_strength > 0.30;

        var acc_disc = vec3f(0.0);
        var trans = 1.0;
        var bulge_trans = 1.0;

        for (var i = 0; i < 12; i = i + 1) {
          let s = slab.s_in + (f32(i) + jitter) * ds;
          let q = in.p0_g + rd_g * s;
          let q_xz = rotate_home_uv(q.xz, is_home);
          let r_q = length(q_xz);
          if (r_q > 1.56) {
            continue;
          }

          let flare = 1.0 + 0.55 * smoothstep(0.25, 1.25, r_q);
          let h_thick = slab_h * 0.58 * flare;
          let h_arm = slab_h * 0.40 * flare;
          let h_dust = slab_h * 0.21 * (0.90 + 0.35 * r_q);

          let z_thick = exp(-pow(q.y / h_thick, 2.0));
          let z_arm = exp(-pow(q.y / h_arm, 2.0));
          let z_dust = exp(-pow(q.y / h_dust, 2.0));

          if (z_thick < 0.004 && z_arm < 0.004 && z_dust < 0.004) {
            continue;
          }

          let theta = atan2(q_xz.y, q_xz.x);
          let log_r = log(max(r_q, 0.045));
          let spiral_angle = theta - log_r * pitch * 0.70;
          let spiral_radius = 0.34 + r_q * 0.58;

          let noise_coarse = textureSampleLevel(
            noise_lut,
            noise_sampler,
            vec3f(q_xz.x * 0.44, q.y * 2.6, q_xz.y * 0.44) + salt_off,
            0.0,
          );
          let noise_spiral = textureSampleLevel(
            noise_lut,
            noise_sampler,
            vec3f(cos(spiral_angle) * spiral_radius, q.y * 4.2 + log_r * 0.16, sin(spiral_angle) * spiral_radius) * 1.45 + salt_off * 1.37,
            0.0,
          );

          let wave = 0.12 * sin(r_q * 10.5 + theta * 2.0);
          let warp = (noise_coarse.r - 0.5) * (0.95 + arm_noise * 1.85) + (noise_spiral.b - 0.5) * 0.55 + wave;
          let base_phase = theta - log_r * pitch;
          let phase = base_phase * arms + warp;

          var major_boost = 1.0;
          if (is_4bar) {
            major_boost = mix(0.62, 1.24, 0.5 + 0.5 * cos(base_phase * 2.0));
          }

          let bar_factor = eval_bar_factor(q_xz, r_q, bar_strength);

          let ridge_core = pow(0.5 + 0.5 * cos(phase), 2.15 / arm_spread) * major_boost;
          let ridge_halo = pow(0.5 + 0.5 * cos(phase), 1.05 / arm_spread) * major_boost;
          let arm_env = smoothstep(0.08, 0.28, r_q) * exp(-r_q * 1.24) * smoothstep(1.48 + ridge_halo * 0.22, 0.42, r_q);
          let thick_env = exp(-r_q * 2.45) * smoothstep(0.02, 0.20, r_q) * smoothstep(1.26, 0.32, r_q);

          // Flocculent 3D star-clouds, feathered spurs & unresolved micro-grain
          let cloud_clump = smoothstep(0.18, 0.86, noise_coarse.r * 0.42 + noise_coarse.g * 0.34 + noise_spiral.b * 0.24);
          let micro_grain = 0.72 + 0.58 * smoothstep(0.38, 0.88, noise_spiral.a);
          let spur = pow(0.5 + 0.5 * cos(phase - 0.90), 2.2) * smoothstep(0.32, 0.82, noise_spiral.b) * 0.52;
          let arm_cloud = (ridge_halo * 0.34 + ridge_core * 0.76 + spur) * arm_env * (0.28 + 0.92 * cloud_clump) * micro_grain * (0.50 + emission_opacity * 0.78);

          let ob_knots = ridge_core * arm_env * smoothstep(0.56, 0.86, noise_coarse.g * 0.55 + noise_spiral.a * 0.45) * 0.58;
          let hii_knots = hii_density * (ridge_core + spur * 0.5) * arm_env * smoothstep(0.58, 0.86, noise_spiral.g) * smoothstep(0.40, 0.80, noise_spiral.b) * 0.95;

          let warm_disc_col = mix(core_col, mid_col, smoothstep(0.10, 0.55, r_q));
          let cloud_col = mix(mid_col, star_cloud_tint, smoothstep(0.16, 0.72, r_q));
          let step_emit = warm_disc_col * (bar_factor * 1.05 + thick_env * 0.46) * z_thick
            + (cloud_col * arm_cloud + ob_col * ob_knots + hii_col * hii_knots) * z_arm;

          // Volumetric 3D molecular dust extinction (spiral inner shock lanes + clumpy equatorial belt)
          let lane_d = pow(0.5 + 0.5 * cos(phase + 0.56), 2.1) * major_boost;
          let dust_clump = smoothstep(0.24, 0.84, noise_spiral.b * 0.54 + noise_coarse.g * 0.46);
          let eq_dust = (0.34 + 0.66 * dust_clump) * smoothstep(1.38, 0.14, r_q) * exp(-r_q * 0.85);
          let sigma_dust = dust_opacity * z_dust * (lane_d * dust_clump * 1.45 + eq_dust * 0.74) * smoothstep(0.06, 0.22, r_q);
          let step_atten = exp(-sigma_dust * ds * 3.8);

          let dust_backlit = vec3f(0.025, 0.013, 0.008) * (1.0 - step_atten) * (0.4 + 0.6 * exp(-r_q * 1.8));
          acc_disc = acc_disc + (step_emit * ds_emit + dust_backlit) * trans;
          trans = trans * step_atten;

          let front_w = smoothstep(s_bulge + ds * 0.5, s_bulge - ds * 0.5, s);
          bulge_trans = bulge_trans * mix(1.0, step_atten, front_w);
        }

        vol_rgb = acc_disc + core_col * bulge * bulge_trans;
      } else {
        vol_rgb = core_col * bulge;
      }
    }

    var far_rgb = vec3f(0.0);
    var far_hit = 0.0;
    if (is_far || far_blend > 0.001) {
      let disc_h = mix(0.058, 0.088, clamp(bulge_r, 0.0, 0.5));
      let slab = intersect_galaxy_slab(in.p0_g, rd_g, d_over_R, disc_h * 1.45);
      var disc_rgb = vec3f(0.0);
      var slab_dust = 1.0;

      if (slab.hit > 0.5) {
        far_hit = 1.0;
        let uv_disc = slab.p.xz;
        let r_disc = length(uv_disc);
        let sf = eval_spiral_frame(uv_disc, r_disc, arms, pitch, bar_strength, arm_noise, salt, true, is_home);

        let asym_n = fbm2(sf.p_uv * 1.65 + vec2f(0.3, -0.4), salt + 5.1);
        let r_warp = (asym_n - 0.5) * 0.28;
        let ridge_core = pow(0.5 + 0.5 * cos(sf.phase), 2.15 / arm_spread) * sf.major_boost;
        let ridge_halo = pow(0.5 + 0.5 * cos(sf.phase), 1.05 / arm_spread) * sf.major_boost;
        let base_disc = exp(-r_disc * 2.95) * smoothstep(0.02, 0.18, r_disc) * smoothstep(1.12 + r_warp, 0.34, r_disc);
        let arm_env = smoothstep(0.08, 0.26, r_disc) * exp(-r_disc * 1.50) * smoothstep(1.42 + r_warp + ridge_halo * 0.22, 0.44, r_disc);

        let gas_n = fbm2(sf.p_uv * 4.8, salt + 7.13);
        let cloud_fbm = 0.55 + 0.75 * gas_n;
        let disc_glow = base_disc * 0.40
          + (ridge_halo * 0.36 + ridge_core * 0.70) * arm_env * cloud_fbm * (0.48 + emission_opacity * 0.80);
        let disc_col = mix(mid_col, star_cloud_tint, smoothstep(0.16, 0.76, r_disc));

        let slab_path = mix(1.0, clamp((slab.s_out - slab.s_in) * 0.55, 0.85, 2.0), smoothstep(0.55, 0.95, edge_on));
        let z_falloff = exp(-pow(slab.p.y / (disc_h * 0.72), 2.0));
        disc_rgb = (core_col * sf.bar_factor * 1.05 + disc_col * disc_glow) * z_falloff * slab_path;

        let inline_dust_w = max(far_blend, in.arm_col.a);
        if (inline_dust_w > 0.01) {
          let far_dust = pow(0.5 + 0.5 * cos(sf.phase + 0.58), 2.1) * dust_opacity
            * smoothstep(0.12, 0.30, r_disc) * exp(-r_disc * 1.35);
          disc_rgb = disc_rgb * (1.0 - clamp(far_dust * 0.54 * inline_dust_w, 0.0, 0.54));
        }
        if (dust_opacity > 0.01 && edge_on > 0.40 && slab.s_in < s_bulge) {
          let p_front = in.p0_g + rd_g * slab.s_in;
          let dust_h = disc_h * 0.38;
          let eq_mask = exp(-pow(p_front.y / dust_h, 2.0)) * smoothstep(1.30, 0.14, length(p_front.xz));
          let dust_tex = 0.68 + 0.52 * fbm2(vec2f(p_front.x * 6.5, p_front.z * 6.5), salt + 17.3);
          let front_w = smoothstep(0.40, 0.84, edge_on);
          slab_dust = 1.0 - clamp(dust_opacity * eq_mask * dust_tex * front_w * 0.98, 0.0, 0.95);
        }
      }
      far_rgb = (core_col * bulge + disc_rgb) * slab_dust;
    }

    rgb = select(mix(vol_rgb, far_rgb, far_blend), far_rgb, is_far);
    if (bulge < 0.002 && max(vol_hit, far_hit) < 0.5) {
      discard;
    }
  } else if (kind == 2) {
    // 3D Elliptical: fixed-orientation de Vaucouleurs triaxial ellipsoid (never rolls with camera).
    let ell_q = 0.62 + 0.34 * fract(salt * 0.37);
    let ell_h = 0.58 + 0.26 * fract(salt * 0.71);
    let rot_a = salt * 0.618;
    let ec = cos(rot_a);
    let es = sin(rot_a);
    let p_rot = vec3f(in.p0_g.x * ec - in.p0_g.z * es, in.p0_g.y / ell_h, (in.p0_g.x * es + in.p0_g.z * ec) / ell_q);
    let d_rot = vec3f(rd_g.x * ec - rd_g.z * es, rd_g.y / ell_h, (rd_g.x * es + rd_g.z * ec) / ell_q);
    let s_raw = -dot(p_rot, d_rot) / max(dot(d_rot, d_rot), 1e-6);
    let s_closest = max(-d_over_R, s_raw);
    let re = length(p_rot + d_rot * s_closest);
    let fwd_vis = smoothstep(-d_over_R - 0.55, -d_over_R + 0.05, s_raw);
    let profile = (exp(-pow(re * 2.15, 0.78)) * 1.35 + exp(-re * 6.2) * 0.78) * fwd_vis;
    silhouette = smoothstep(1.56, 0.32, re);
    rgb = mix(arm_col, core_col, smoothstep(0.72, 0.04, re)) * profile;
  } else if (kind == 3) {
    // 3D Lenticular: oblate bulge + smooth 3D disc slab
    let b_rx = max(0.10, bulge_r * 0.88);
    let b_ry = max(0.062, bulge_r * 0.50);
    let inv_ba = vec3f(1.0 / b_rx, 1.0 / b_ry, 1.0 / b_rx);
    let p_bs = in.p0_g * inv_ba;
    let d_bs = rd_g * inv_ba;
    let s_raw = -dot(p_bs, d_bs) / max(dot(d_bs, d_bs), 1e-6);
    let s_bulge = max(-d_over_R, s_raw);
    let r_bulge_3d = length(p_bs + d_bs * s_bulge);
    let bulge = (exp(-pow(r_bulge_3d * 1.15, 0.80)) * 1.38 + exp(-r_bulge_3d * 8.5) * 0.82)
      * smoothstep(-d_over_R - 0.55, -d_over_R + 0.05, s_raw);

    let disc_h = mix(0.036, 0.058, clamp(bulge_r, 0.0, 0.5));
    let slab = intersect_galaxy_slab(in.p0_g, rd_g, d_over_R, disc_h * 1.35);
    var disc_rgb = vec3f(0.0);
    var slab_dust = 1.0;
    if (slab.hit > 0.5) {
      let r_disc = length(slab.p.xz);
      let z_falloff = exp(-pow(slab.p.y / (disc_h * 0.72), 2.0));
      let slab_path = mix(1.0, clamp((slab.s_out - slab.s_in) * 0.50, 0.85, 1.8), smoothstep(0.55, 0.95, edge_on));
      var disc = exp(-r_disc * 2.65) * 0.56 * z_falloff * slab_path;
      if (is_far && dust_opacity > 0.05) {
        let far_ring_dust = smoothstep(0.28, 0.54, r_disc) * smoothstep(0.88, 0.58, r_disc) * dust_opacity * 0.28;
        disc = disc * (1.0 - clamp(far_ring_dust, 0.0, 0.35));
      }
      disc_rgb = mid_col * disc;
      if (dust_opacity > 0.05 && edge_on > 0.45 && slab.s_in < s_bulge) {
        let p_front = in.p0_g + rd_g * slab.s_in;
        let eq_mask = exp(-pow(p_front.y / (disc_h * 0.44), 2.0)) * smoothstep(1.18, 0.25, length(p_front.xz));
        slab_dust = 1.0 - clamp(dust_opacity * eq_mask * smoothstep(0.45, 0.88, edge_on) * 0.65, 0.0, 0.72);
      }
    }
    rgb = (core_col * bulge + disc_rgb) * slab_dust;
  } else if (kind == 4) {
    // 3D Irregular (e.g. LMC/SMC): true volumetric 3D raymarch in oblate ellipsoid using periodic 3D noise_lut
    let inv_ia = vec3f(1.0 / 1.18, 1.0 / 0.52, 1.0 / 0.98);
    let r_max = 1.38;
    let p0_e = in.p0_g * inv_ia;
    let rd_e = rd_g * inv_ia;
    let hit = ray_ellipsoid_bounds(p0_e, rd_e, d_over_R, r_max);
    if (hit.y > hit.x) {
      let span = hit.y - hit.x;
      let salt_off = salt_offset(salt);
      var acc_rgb = vec3f(0.0);
      if (is_far) {
        let ds = span * 0.5;
        for (var i = 0; i < 2; i = i + 1) {
          let s = hit.x + (f32(i) + 0.5) * ds;
          let q = in.p0_g + rd_g * s;
          let r_e = length(q * inv_ia);
          let q_xz = rotate_home_uv(q.xz, is_home);
          let q_rot = vec3f(q_xz.x, q.y, q_xz.y);
          let n_coarse = textureSampleLevel(noise_lut, noise_sampler, q_rot * 0.40 + salt_off, 0.0).r;
          let n_fine = textureSampleLevel(noise_lut, noise_sampler, q_rot * 0.96 + salt_off * 1.73, 0.0).g;
          let env = smoothstep(1.36, 0.20, r_e) * exp(-r_e * 1.35);
          let clump = smoothstep(0.24, 0.78, n_coarse * 0.64 + n_fine * 0.36) * env;
          let hii = smoothstep(0.62, 0.88, n_fine) * hii_density * env;
          let step_col = mix(core_col, arm_col, smoothstep(0.15, 0.78, r_e)) * clump * 1.15
            + vec3f(0.98, 0.24, 0.50) * hii * 0.85;
          acc_rgb = acc_rgb + step_col * ds;
        }
      } else {
        let steps = 6;
        let ds = span / f32(steps);
        let jitter = body_ign(in.position.xy);
        for (var i = 0; i < 6; i = i + 1) {
          let s = hit.x + (f32(i) + jitter) * ds;
          let q = in.p0_g + rd_g * s;
          let q_asym = q + vec3f(0.14 * sin(salt * 3.1), 0.05 * cos(salt * 5.7), -0.11 * cos(salt * 2.3));
          let r_e = length(q_asym * inv_ia);
          let q_xz = rotate_home_uv(q_asym.xz, is_home);
          let q_rot = vec3f(q_xz.x, q_asym.y, q_xz.y);
          let tap1 = textureSampleLevel(noise_lut, noise_sampler, q_rot * 0.40 + salt_off, 0.0);
          let tap2 = textureSampleLevel(noise_lut, noise_sampler, q_rot * 0.96 + salt_off * 1.73, 0.0);
          let density_mix = tap1.r * 0.56 + tap2.g * 0.28 + tap2.b * 0.16;
          let env = smoothstep(1.36, 0.20, r_e) * exp(-r_e * 1.35);
          let clump = smoothstep(0.22, 0.76, density_mix) * env;
          let hii = smoothstep(0.60, 0.86, tap2.g * 0.6 + tap1.b * 0.4) * hii_density * env;
          let step_col = mix(core_col, arm_col, smoothstep(0.14, 0.78, r_e)) * clump * 1.05
            + vec3f(0.98, 0.24, 0.50) * hii * 0.80;
          acc_rgb = acc_rgb + step_col * ds;
        }
      }
      rgb = acc_rgb * 0.85;
      silhouette = 1.0;
    } else {
      rgb = vec3f(0.0);
      silhouette = 0.0;
    }
  } else if (kind == 5) {
    // 3D Ring galaxy: oblate central bulge + intersected 3D outer ring slab
    let b_rx = max(0.10, bulge_r * 0.85);
    let b_ry = max(0.058, bulge_r * 0.48);
    let inv_ba = vec3f(1.0 / b_rx, 1.0 / b_ry, 1.0 / b_rx);
    let p_bs = in.p0_g * inv_ba;
    let d_bs = rd_g * inv_ba;
    let s_raw = -dot(p_bs, d_bs) / max(dot(d_bs, d_bs), 1e-6);
    let s_bulge = max(-d_over_R, s_raw);
    let r_bulge_3d = length(p_bs + d_bs * s_bulge);
    let core = exp(-r_bulge_3d * 2.4) * 1.08 * smoothstep(-d_over_R - 0.55, -d_over_R + 0.05, s_raw);

    let disc_h = mix(0.036, 0.056, clamp(bulge_r, 0.0, 0.5));
    let slab = intersect_galaxy_slab(in.p0_g, rd_g, d_over_R, disc_h * 1.35);
    var ring_rgb = vec3f(0.0);
    if (slab.hit > 0.5) {
      let r_disc = length(slab.p.xz);
      let p_uv = rotate_home_uv(slab.p.xz, is_home);
      let warp_r = (fbm2(p_uv * 2.8, salt + 3.1) - 0.5) * 0.09;
      let ring_dist = abs(r_disc + warp_r - 0.58);
      let ring_noise = select(0.65 + 0.65 * fbm2(p_uv * 5.5, salt), 0.52 + 0.78 * fbm_ridged(p_uv * 5.8, salt), !is_far);
      let z_falloff = exp(-pow(slab.p.y / (disc_h * 0.72), 2.0));
      let slab_path = mix(1.0, clamp((slab.s_out - slab.s_in) * 0.50, 0.85, 1.8), smoothstep(0.55, 0.95, edge_on));
      let ring = exp(-(ring_dist * ring_dist) / 0.022) * ring_noise * z_falloff * slab_path;
      ring_rgb = arm_col * ring * 1.18;
    }
    rgb = core_col * core + ring_rgb;
  } else {
    let r = length(in.uv);
    if (r > 1.56) {
      discard;
    }
    silhouette = smoothstep(1.40, 0.55, r);
    if (kind == 6) {
      // Intergalactic rogue star: crisp glowing point + soft halo
      let core = exp(-r * r * 36.0) * 1.6 + exp(-r * 4.5) * 0.35;
      rgb = core_col * core;
    } else if (kind == 7) {
      // Intergalactic black hole: dark shadow + luminous photon ring & accretion glow
      let shadow = smoothstep(0.16, 0.27, r);
      let photon_ring = exp(-pow((r - 0.28) / 0.09, 2.0)) * 1.5;
      let disk = exp(-r * 3.2) * 0.65 * (0.7 + 0.5 * fbm2(in.uv * 4.5, salt));
      rgb = mix(core_col, arm_col, smoothstep(0.25, 0.8, r)) * (photon_ring + disk) * shadow;
    } else {
      // Intergalactic megastructure: geometric ring & radial lattice shimmer
      let outer_ring = exp(-pow((r - 0.54) / 0.08, 2.0)) * 1.2;
      let inner_core = exp(-r * r * 18.0) * 0.7;
      let angle = atan2(in.uv.y, in.uv.x);
      let spoke = pow(abs(cos(angle * 3.0)), 14.0) * smoothstep(0.15, 0.55, r) * smoothstep(0.8, 0.55, r);
      rgb = core_col * inner_core + arm_col * (outer_ring + spoke * 0.7);
    }
  }

  var out_rgb = rgb * brightness * silhouette;
  if (in.arm_col.a > 0.02 && sky_params.cam_forward.w > 0.001) {
    let w_len = length(in.world_pos);
    if (w_len > 1e-9) {
      let mw_trans = eval_milky_way_dust_trans(in.world_pos / w_len, 10.0, sky_params, noise_lut, noise_sampler);
      out_rgb = out_rgb * mix(vec3f(1.0), mw_trans, in.arm_col.a);
    }
  }
  return vec4f(out_rgb, 1.0);
}

// Optical extinction dust-lane pass for resolved disc galaxies (`kind` 0, 1, 3):
// Drawn in premultiplied-alpha mode *after* the 60k disc stars so dark dust lanes attenuate
// both continuous galactic gas/bar light and stars behind them.
@fragment
fn fs_dust(in: BodyOut) -> @location(0) vec4f {
  // Screen-space derivative MUST run in uniform control flow before any discard.
  let ray_len = max(length(in.ray_g.xyz), 1e-6);
  let rd_g = in.ray_g.xyz / ray_len;
  let eye_dist_R = ray_len * in.ray_g.w;
  let px_scale = length(fwidth(rd_g)) * max(in.uv.x, 1e-4);
  let far_blend = smoothstep(0.035, 0.095, px_scale);
  let kind = i32(round(in.meta_a.x));
  if (far_blend >= 0.99 || (kind != 0 && kind != 1 && kind != 3)) {
    discard;
  }

  let dust_opacity = in.shape_b.x;
  let brightness = in.meta_a.w;
  if (dust_opacity <= 0.01 || brightness <= 0.005) {
    discard;
  }

  let disc_h = mix(0.065, 0.095, clamp(max(0.08, in.shape_a.y), 0.0, 0.5));
  let slab = intersect_galaxy_slab(in.p0_g, rd_g, eye_dist_R, disc_h);
  if (slab.hit < 0.5) {
    discard;
  }

  let uv_disc = slab.p.xz;
  let r = length(uv_disc);
  let arms = max(1.0, in.meta_a.y);
  let pitch = in.meta_a.z;
  let bar_strength = in.shape_a.x;
  let arm_noise = in.shape_a.w;
  let salt = in.shape_b.w;
  let edge_fade = smoothstep(1.42, 0.44, r);
  let is_home = in.arm_col.a < 0.5;
  let e_blend = smoothstep(0.55, 0.88, in.core_col.a);

  var dust_density = 0.0;

  if (kind == 3) {
    // Lenticular: subtle outer dust ring silhouette
    dust_density = 0.24 * smoothstep(0.32, 0.58, r) * smoothstep(0.88, 0.62, r) * fbm_ridged(uv_disc * 5.2, salt + 19.4);
  } else {
    let sf = eval_spiral_frame(uv_disc, r, arms, pitch, bar_strength, arm_noise, salt, false, is_home);

    // 1. Primary concave inner-arm molecular dust lanes hugging compressed spiral shocks
    let inner_lane = pow(0.5 + 0.5 * cos(sf.phase + 0.58), 2.35) * sf.major_boost;
    let shear_fil = fbm_ridged(vec2f(sf.flow_uv.x * 1.85, sf.flow_uv.y * 2.85), salt + 19.4);
    let fine_fil = fbm_ridged(vec2f(sf.flow_uv.x * 3.6 + 2.1, sf.flow_uv.y * 5.1), salt + 37.9);
    let primary_dust = inner_lane * (0.48 * shear_fil + 0.52 * fine_fil) * smoothstep(0.11, 0.30, r);

    // 2. Feathery secondary dust spurs crossing inter-arm gaps
    let cross_spurs = pow(0.5 + 0.5 * cos(sf.phase - 0.55), 1.6) * fine_fil * smoothstep(0.18, 0.40, r) * 0.34;

    // 3. Curved bar-leading dust lanes winding into the nuclear ring
    let bar_lane_y = abs(sf.p_uv.y - tanh(sf.p_uv.x * 18.0) * 0.038);
    let bar_dust = bar_strength * exp(-pow(bar_lane_y / 0.032, 2.0))
      * smoothstep(0.05, 0.14, r) * smoothstep(0.38, 0.18, r) * (0.45 + 0.55 * shear_fil) * 0.55;

    let face_dust = (primary_dust + cross_spurs) * exp(-r * 0.95) + bar_dust;

    // 4. Edge-on 3D equatorial molecular dust belt attenuating background stars behind the midplane
    var edge_dust = 0.0;
    if (e_blend > 0.01) {
      let salt_off = salt_offset(salt);
      var edge_acc = 0.0;
      for (var k = 0; k < 3; k = k + 1) {
        let sk = mix(slab.s_in, mix(slab.s_in, slab.s_out, 0.65), (f32(k) + 0.5) / 3.0);
        let qk = in.p0_g + rd_g * sk;
        let qk_xz = rotate_home_uv(qk.xz, is_home);
        let rk = length(qk_xz);
        let h_d = disc_h * 0.38 * (0.90 + 0.35 * rk);
        let zk = exp(-pow(qk.y / h_d, 2.0));
        let tap = textureSampleLevel(
          noise_lut,
          noise_sampler,
          vec3f(qk_xz.x * 0.65, qk.y * 4.5, qk_xz.y * 0.65) + salt_off,
          0.0,
        );
        let clump = smoothstep(0.22, 0.82, tap.b * 0.56 + tap.g * 0.44);
        edge_acc = edge_acc + zk * (0.35 + 0.65 * clump) * smoothstep(1.38, 0.14, rk) * exp(-rk * 0.72);
      }
      edge_dust = (edge_acc / 3.0) * 1.25;
    }

    dust_density = face_dust * (1.0 - e_blend) + edge_dust * e_blend;
  }

  let dust_alpha = clamp(
    dust_density * dust_opacity * clamp(brightness, 0.0, 1.0) * mix(edge_fade, 1.0, e_blend) * (1.0 - far_blend),
    0.0,
    0.76,
  );
  if (dust_alpha <= 0.004) {
    discard;
  }

  // Warm carbonaceous dust scatter (subtle backlit brown-amber hint, never pitch-black voids)
  let warm_dust = vec3f(0.020, 0.010, 0.007);
  return vec4f(warm_dust * dust_alpha, dust_alpha);
}
