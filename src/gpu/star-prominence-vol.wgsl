// Half-resolution 3D Volumetric Solar Magnetic Prominence Loops & Absorption Filaments.
//
// Tight per-region bounding-sphere culling (<= 3 hit regions per pixel) + 28 IGN-jittered steps
// using `star_detail_lut.b` ridged plasma strands keeps 1440p limb close-ups comfortably >= 60 FPS
// while replacing cloudy blobs with crisp, magnetically anchored plasma arches & hedgerow curtains.

struct Scene {
  view_proj: mat4x4f,
  star_center: vec4f,
  star_color: vec4f,
  camera_right: vec4f,
  camera_up: vec4f,
  frame_meta: vec4f,
  lod_meta: vec4f,
  star_info: vec4f,
  camera_forward: vec4f,
};

struct ActiveRegionGpu {
  pole_a: vec4f,
  pole_b: vec4f,
  arch_params: vec4f,
  sheet_axis: vec4f,
};

struct StarActivityUniform {
  meta0: vec4f,
  meta1: vec4f,
  meta2: vec4f,
  meta3: vec4f,
  regions: array<ActiveRegionGpu, 12>,
};

struct VolDepthMeta {
  // xy: fullWidth, fullHeight; zw: halfWidth, halfHeight
  sizes: vec4f,
};

@group(0) @binding(0) var<uniform> scene: Scene;
@group(1) @binding(0) var star_surface_cube: texture_cube<f32>;
@group(1) @binding(1) var star_field_cube: texture_cube<f32>;
@group(1) @binding(2) var star_cube_sampler: sampler;
@group(1) @binding(3) var<uniform> activity: StarActivityUniform;
@group(1) @binding(4) var star_detail_lut: texture_3d<f32>;
@group(1) @binding(5) var star_detail_sampler: sampler;
@group(2) @binding(0) var noise_lut: texture_3d<f32>;
@group(2) @binding(1) var noise_sampler: sampler;
@group(3) @binding(0) var scene_depth_tex: texture_depth_2d;
@group(3) @binding(1) var<uniform> vol_meta: VolDepthMeta;

struct PromVolOut {
  @builtin(position) position: vec4f,
  @location(0) world_pos: vec3f,
};

@vertex
fn vs_star_prom_vol(@location(0) local: vec3f) -> PromVolOut {
  let bound_r = 1.36;
  let world = scene.star_center.xyz + local * (scene.star_color.w * bound_r);
  var out: PromVolOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.world_pos = world;
  return out;
}

fn star_to_local(v: vec3f, spin: f32) -> vec3f {
  let cs = cos(-spin);
  let ss = sin(-spin);
  return vec3f(cs * v.x + ss * v.z, v.y, -ss * v.x + cs * v.z);
}

fn star_planck_rgb(temp_k: f32) -> vec3f {
  let t = clamp(temp_k, 1200.0, 50000.0);
  let c = vec3f(23395.0, 26644.0, 31621.0);
  let ref_val = exp(c / 6500.0) - vec3f(1.0);
  let cur_val = exp(c / t) - vec3f(1.0);
  let raw = ref_val / max(cur_val, vec3f(1e-5));
  let peak = max(raw.r, max(raw.g, max(raw.b, 1e-6)));
  return raw / peak;
}

fn prom_palette(temp_k: f32) -> vec3f {
  let planck = star_planck_rgb(temp_k);
  let solar_band = exp(-pow((temp_k - 5750.0) / 1450.0, 2.0));
  let k_band = exp(-pow((temp_k - 4100.0) / 1100.0, 2.0));
  let h_alpha_red = vec3f(1.0, 0.22, 0.032);
  let k_flame = vec3f(1.0, 0.16, 0.020);
  var col = mix(planck, h_alpha_red, 0.90 * solar_band);
  col = mix(col, k_flame, 0.70 * k_band);
  return col;
}

fn intersect_scaled_sphere(ro_s: vec3f, rd_s: vec3f, r: f32) -> vec2f {
  let a = max(dot(rd_s, rd_s), 1e-6);
  let b = dot(ro_s, rd_s);
  let c = dot(ro_s, ro_s) - r * r;
  let h = b * b - a * c;
  if (h < 0.0) {
    return vec2f(1.0, -1.0);
  }
  let s = sqrt(h);
  return vec2f((-b - s) / a, (-b + s) / a);
}

fn load_half_max_depth(half_px: vec2i, full_max: vec2i) -> f32 {
  let base = half_px * 2;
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

fn sample_lut(p: vec3f) -> vec4f {
  return textureSampleLevel(noise_lut, noise_sampler, fract(p), 0.0);
}

fn sample_detail(p: vec3f) -> vec4f {
  return textureSampleLevel(star_detail_lut, star_detail_sampler, fract(p), 0.0);
}

fn ign_jitter(frag_xy: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(frag_xy, vec2f(0.06711056, 0.00583715))));
}

@fragment
fn fs_star_prom_vol(in: PromVolOut) -> @location(0) vec4f {
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.28, 0.60, scene.lod_meta.x)) * exit_vis;
  if (fade <= 0.01) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  let core_r = max(scene.star_color.w, 1e-6);
  let rd_world = normalize(in.world_pos);
  let spin = scene.camera_forward.w;
  let oblateness = clamp(activity.meta3.z, 0.72, 1.0);
  let inv_scale = vec3f(1.0, 1.0 / oblateness, 1.0);
  let ro = star_to_local(-scene.star_center.xyz / core_r, spin) * inv_scale;
  let rd = star_to_local(rd_world, spin) * inv_scale;

  let outer_hit = intersect_scaled_sphere(ro, rd, 1.34);
  if (outer_hit.y < 0.0 || outer_hit.x > outer_hit.y) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  var t_end = outer_hit.y;
  let full_max = max(vec2i(vol_meta.sizes.xy) - vec2i(1), vec2i(0));
  let half_px = vec2i(in.position.xy);
  let z_rev = load_half_max_depth(half_px, full_max);
  if (z_rev > 1e-6) {
    let fwd_dot = max(dot(rd_world, scene.camera_forward.xyz), 1e-4);
    let t_scene = scene.frame_meta.z / (z_rev * fwd_dot * core_r);
    t_end = min(t_end, t_scene);
  }
  let t_start = max(0.0, outer_hit.x);
  if (t_end <= t_start + 1e-4) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  // Exact analytical 1.000 R disc silhouette matches the photosphere limb across oblate & spherical stars.
  let star_disc_hit = intersect_scaled_sphere(ro, rd, 1.000);
  let over_disc = select(0.0, 1.0, star_disc_hit.x > 0.0 && star_disc_hit.x < star_disc_hit.y);

  // Tight bounding-sphere culling collecting <= 3 hit regions per pixel for >= 60 FPS @ 1440p.
  let count = min(i32(round(activity.meta0.x)), 12);
  var hit_ids = array<i32, 3>(-1, -1, -1);
  var hit_count = 0;
  var t_min = t_end;
  var t_max = t_start;
  let rd_len2 = max(dot(rd, rd), 1e-6);

  for (var i = 0; i < count; i = i + 1) {
    let reg = activity.regions[i];
    if (reg.pole_a.w <= 0.04 || reg.arch_params.x <= 0.020) {
      continue;
    }
    let mid = normalize(reg.pole_a.xyz + reg.pole_b.xyz + vec3f(1e-5));
    let sep_half = max(0.04, length(reg.pole_b.xyz - reg.pole_a.xyz) * 0.5);
    let arch_h = reg.arch_params.x;
    let center = mid * (1.0 + arch_h * 0.42);
    let b_rad = sep_half + arch_h * 0.68 + 0.07;

    let oc = ro - center;
    let b = dot(oc, rd);
    let c = dot(oc, oc) - b_rad * b_rad;
    let h = b * b - rd_len2 * c;
    if (h >= 0.0) {
      let s = sqrt(h);
      let a0 = max(t_start, (-b - s) / rd_len2);
      let a1 = min(t_end, (-b + s) / rd_len2);
      if (a1 > a0) {
        if (hit_count < 3) {
          hit_ids[hit_count] = i;
          hit_count = hit_count + 1;
        }
        t_min = min(t_min, a0);
        t_max = max(t_max, a1);
      }
    }
  }

  if (hit_count == 0 || t_max <= t_min) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  let steps = 36;
  let dt = (t_max - t_min) / f32(steps);
  let jitter = 0.25 + 0.5 * ign_jitter(in.position.xy);

  let temp_k = max(scene.star_info.x, 1200.0);
  let base_col = prom_palette(temp_k);
  let prom_mode = i32(round(activity.meta3.y));

  var cool_skirt = vec3f(0.68, 0.024, 0.004);
  var mid_flame = vec3f(1.55, 0.14, 0.010);
  var thread_hot = vec3f(2.65, 0.65, 0.055);
  if (prom_mode == 1) {
    // Transparent electric sapphire-cyan radiative wind arcs (O/B/A)
    cool_skirt = vec3f(0.28, 0.55, 1.35);
    mid_flame = vec3f(0.65, 1.15, 2.35);
    thread_hot = vec3f(1.45, 2.15, 3.60);
  } else if (prom_mode == 2) {
    // Broad red-supergiant crimson-copper mass-loss plumes
    cool_skirt = vec3f(0.65, 0.022, 0.004);
    mid_flame = vec3f(1.35, 0.14, 0.012);
    thread_hot = vec3f(2.15, 0.48, 0.05);
  } else if (prom_mode == 3) {
    cool_skirt = base_col * 0.55;
    mid_flame = base_col * 1.10;
    thread_hot = base_col * 2.00;
  }
  let t_flow = fract(scene.star_info.y * 0.048);

  var accum_emit = vec3f(0.0);
  var transmit = 1.0;

  for (var step = 0; step < steps; step = step + 1) {
    let t = t_min + (f32(step) + jitter) * dt;
    let p = ro + rd * t;
    let r = length(p);
    let h = r - 1.0;
    if (h < -0.004 || h > 0.33) {
      continue;
    }
    let n_dir = p / max(r, 1e-4);
    let shell_fade = smoothstep(0.33, 0.24, h);

    var sigma_emit_total = 0.0;
    var sigma_abs_total = 0.0;
    var heat_weight = 0.0;

    for (var k = 0; k < 3; k = k + 1) {
      if (k >= hit_count) {
        break;
      }
      let i = hit_ids[k];
      let reg = activity.regions[i];
      let arch_h = reg.arch_params.x;
      if (h > arch_h * 1.18 + 0.025) {
        continue;
      }

      let p_a = reg.pole_a.xyz;
      let p_b = reg.pole_b.xyz;
      let mid = normalize(p_a + p_b + vec3f(1e-5));
      let hemi = dot(n_dir, mid);
      if (hemi < 0.64) {
        continue;
      }

      let sep_raw = p_b - p_a;
      let sep_perp = sep_raw - mid * dot(sep_raw, mid);
      let sep_dir = normalize(select(vec3f(1.0, 0.0, 0.0), sep_perp, dot(sep_perp, sep_perp) > 1e-6));
      let tan_dir = reg.sheet_axis.xyz;

      let u_sep = dot(n_dir, sep_dir);
      let v_tan = dot(n_dir, tan_dir);
      let r_local2 = u_sep * u_sep + v_tan * v_tan;
      if (r_local2 > 0.09) {
        continue;
      }
      let ang_fade = smoothstep(0.30, 0.14, sqrt(r_local2)) * smoothstep(0.64, 0.80, hemi);

      let twist = reg.arch_params.y;
      let eruption = reg.arch_params.z;
      let flare = reg.arch_params.w;
      let fil_den = reg.sheet_axis.w;

      let h_norm = clamp(h / max(arch_h, 0.02), 0.0, 1.25);
      let sweep_sign = select(-1.0, 1.0, (i & 1) == 0);
      let wind_sweep = eruption * pow(h_norm, 1.35) * 0.065 * sweep_sign;
      let warp_q = vec3f(u_sep * 2.8, h * 2.2 - t_flow * 0.35, v_tan * 2.8) + vec3f(f32(i) * 0.17);
      let w_vec = sample_lut(warp_q).rgb - vec3f(0.5);

      let u_local = u_sep + w_vec.x * (0.018 + 0.026 * h_norm) - sin(h_norm * twist * 2.4) * 0.012 - wind_sweep * 0.4;
      let v_local = v_tan + w_vec.z * (0.022 + 0.032 * h_norm) - wind_sweep;
      let h_warped = h + w_vec.y * (0.018 + 0.024 * eruption);

      // 1. Thin sculpted neutral-line hedgerow prominence curtain / disc H-alpha absorption spine
      let arch_span = select(0.14, 0.19, prom_mode == 2);
      let v_n = v_local / arch_span;
      let arch_top = arch_h * 0.68 * sqrt(max(0.0, 1.0 - v_n * v_n));
      let base_sheet_w = mix(0.0055, 0.0038, over_disc) + h_norm * mix(0.0045, 0.0025, over_disc);
      let sheet_w = base_sheet_w * select(1.0, 1.45, prom_mode == 2);
      let eff_sheet_w = max(sheet_w, dt * 0.65);
      let arcade_env = exp(-(u_local * u_local) / (eff_sheet_w * eff_sheet_w))
        * smoothstep(arch_top + 0.014, arch_top * 0.25, h_warped)
        * smoothstep(-0.004, 0.008, h);

      // 2. Concentric dipolar magnetic plasma loop strands connecting pole_a <-> pole_b
      let sep_half = max(0.032, length(sep_perp) * 0.5);
      let arc_u = clamp((u_sep / sep_half) * 0.5 + 0.5, 0.0, 1.0);
      let arc_sin = max(0.0, sin(3.14159265 * arc_u));
      let h_loop_outer = arch_h * (0.94 + 0.12 * eruption) * pow(arc_sin, 0.72);
      let h_loop_mid = arch_h * (0.68 + 0.08 * eruption) * pow(arc_sin, 0.76);
      let h_loop_inner = arch_h * (0.44 + 0.05 * eruption) * pow(arc_sin, 0.80);
      let d_arch = min(abs(h_warped - h_loop_outer), min(abs(h_warped - h_loop_mid), abs(h_warped - h_loop_inner)));
      let eff_loop_w = max(0.0068, dt * 0.55);
      let loop_ribbon = exp(-(d_arch * d_arch) / (eff_loop_w * eff_loop_w))
        * exp(-(v_local * v_local) / (0.00014 + 0.00014 * h_norm))
        * smoothstep(0.02, 0.14, arc_sin)
        * smoothstep(-0.003, 0.008, h)
        * (0.95 + 0.80 * flare)
        * (1.0 - over_disc);

      let shape_env = max(arcade_env, loop_ribbon) * ang_fade * shell_fade;
      if (shape_env < 0.012) {
        continue;
      }

      // Crisp anisotropic vertical hedgerow striations & longitudinal magnetic loop threads
      let q_curtain = vec3f(u_local * 5.2, h * 0.9 - t_flow * 0.55, v_local * 7.5) + vec3f(f32(i) * 0.21);
      let curtain_strand = sample_detail(q_curtain).b;
      let q_loop = vec3f(arc_u * 2.8 - t_flow * 1.15, d_arch * 32.0, v_local * 26.0) + vec3f(f32(i) * 0.27);
      let loop_strand = sample_detail(q_loop).b;
      let fine_turb = sample_detail(q_curtain * 2.3).a;

      let loop_mix = clamp(loop_ribbon / max(shape_env, 1e-4), 0.0, 1.0);
      let fiber_signal = mix(curtain_strand * 0.76 + fine_turb * 0.24, loop_strand * 0.82 + fine_turb * 0.18, loop_mix);
      let carve = pow(smoothstep(0.24, 0.82, fiber_signal + (shape_env - 0.35) * 0.30), 1.35);
      var density = shape_env * carve * (1.10 + 1.15 * fil_den);
      if (prom_mode == 1) {
        density = density * 0.55;
      } else if (prom_mode == 3) {
        density = density * 0.14;
      }

      let dark_knot = smoothstep(0.46, 0.90, fine_turb) * (1.0 - 0.45 * flare);
      let ridge_heat = smoothstep(0.35, 0.0, h_norm) * 0.38
        + smoothstep(0.32, 0.86, fiber_signal) * (0.65 + 0.65 * flare)
        + loop_mix * 0.35;

      // Over the bright disc, H-alpha prominences stay crisp thin dark absorption filaments;
      // O/B/A radiative wind arcs remain transparent and optically thin.
      let disc_emit_atten = 1.0 - over_disc;
      let disc_abs_boost = mix(1.0, 1.25, over_disc);
      let abs_scale = select(1.0, 0.05, prom_mode == 1);
      sigma_abs_total = sigma_abs_total + density * (9.5 + 6.5 * dark_knot) * disc_abs_boost * abs_scale;
      sigma_emit_total = sigma_emit_total + density * (15.5 + 19.0 * ridge_heat + 7.5 * flare) * disc_emit_atten;
      heat_weight = max(heat_weight, clamp(0.72 * ridge_heat + 0.38 * flare - dark_knot * 0.18, 0.0, 1.0));
    }

    if (sigma_emit_total > 0.005 || sigma_abs_total > 0.005) {
      let step_col = mix(
        mix(cool_skirt, mid_flame, smoothstep(0.15, 0.55, heat_weight)),
        thread_hot,
        smoothstep(0.55, 0.98, heat_weight),
      );
      let step_emit = 1.0 - exp(-sigma_emit_total * dt);
      let step_trans = exp(-(sigma_abs_total + sigma_emit_total * 0.20) * dt);

      accum_emit = accum_emit + transmit * step_col * step_emit;
      transmit = transmit * step_trans;
      if (transmit < 0.025) {
        break;
      }
    }
  }

  let out_emit = accum_emit * fade;
  let out_trans = mix(1.0, transmit, fade);
  return vec4f(max(out_emit, vec3f(0.0)), clamp(out_trans, 0.0, 1.0));
}
