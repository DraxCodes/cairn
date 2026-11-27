// Phase C1: Half-resolution 3D Volumetric Tornadic Solar Prominences & Disc Filaments.
//
// Carves domain-warped, filament-stretched magnetic sheets and braided eruptive stems into crisp
// fibrous plasma strands (eliminating smooth ellipsoid/mushroom silhouettes). When raymarching over
// the solar disc, dense cool filament spines cleanly absorb starlight without smearing bright haze.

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
  let bound_r = 1.54;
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
  let h_alpha_gold = vec3f(1.0, 0.34, 0.032);
  let k_flame = vec3f(1.0, 0.22, 0.020);
  var col = mix(planck, h_alpha_gold, 0.88 * solar_band);
  col = mix(col, k_flame, 0.65 * k_band);
  return col;
}

fn intersect_sphere_origin(ro: vec3f, rd: vec3f, r: f32) -> vec2f {
  let b = dot(ro, rd);
  let c = dot(ro, ro) - r * r;
  let h = b * b - c;
  if (h < 0.0) {
    return vec2f(1.0, -1.0);
  }
  let s = sqrt(h);
  return vec2f(-b - s, -b + s);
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
  let ro = star_to_local(-scene.star_center.xyz / core_r, spin);
  let rd = normalize(star_to_local(rd_world, spin));

  let outer_hit = intersect_sphere_origin(ro, rd, 1.50);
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

  // Geometric disc-silhouette test before depth truncation so foreground transiting bodies
  // cannot flip a front-side prominence segment from dark absorption into bright haze.
  let star_disc_hit = intersect_sphere_origin(ro, rd, 1.008);
  let over_disc = select(0.0, 1.0, star_disc_hit.x > 0.0 && star_disc_hit.x < star_disc_hit.y);

  // Fast active-region bounding-sphere culling
  let count = min(i32(round(activity.meta0.x)), 12);
  var hit_mask: u32 = 0u;
  var t_min = t_end;
  var t_max = t_start;

  for (var i = 0; i < count; i = i + 1) {
    let reg = activity.regions[i];
    if (reg.pole_a.w <= 0.04 || reg.arch_params.x <= 0.025) {
      continue;
    }
    let mid = normalize(reg.pole_a.xyz + reg.pole_b.xyz + vec3f(1e-5));
    let arch_h = reg.arch_params.x;
    let center = mid * (1.0 + arch_h * 0.45);
    let b_rad = arch_h * 1.18 + 0.40;

    let oc = ro - center;
    let b = dot(oc, rd);
    let c = dot(oc, oc) - b_rad * b_rad;
    let h = b * b - c;
    if (h >= 0.0) {
      let s = sqrt(h);
      let a0 = max(t_start, -b - s);
      let a1 = min(t_end, -b + s);
      if (a1 > a0) {
        hit_mask = hit_mask | (1u << u32(i));
        t_min = min(t_min, a0);
        t_max = max(t_max, a1);
      }
    }
  }

  if (hit_mask == 0u || t_max <= t_min) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  let steps = 48;
  let dt = (t_max - t_min) / f32(steps);
  let px_hash = fract(sin(dot(in.position.xy, vec2f(12.9898, 78.233))) * 43758.5453);
  let jitter = 0.5 + (px_hash - 0.5) * 0.25;

  let temp_k = max(scene.star_info.x, 1800.0);
  let base_col = prom_palette(temp_k);
  let hot_t = clamp((temp_k - 6800.0) / 7000.0, 0.0, 1.0);
  let cool_skirt = mix(base_col * vec3f(0.95, 0.22, 0.03), base_col * 0.65, hot_t);
  let mid_amber = mix(base_col * vec3f(1.45, 0.56, 0.08), base_col * 1.10, hot_t);
  let thread_hot = mix(vec3f(2.15, 1.05, 0.24), vec3f(1.35, 1.65, 2.2), hot_t);
  // Wrapped f32-safe native-FPS fluid plasma flow along loops & tornadic columns
  let t_flow = fract(scene.star_info.y * 0.048);

  var accum_emit = vec3f(0.0);
  var transmit = 1.0;

  for (var step = 0; step < steps; step = step + 1) {
    let t = t_min + (f32(step) + jitter) * dt;
    let p = ro + rd * t;
    let r = length(p);
    let h = r - 1.0;
    if (h < -0.008 || h > 0.49) {
      continue;
    }
    let n_dir = p / max(r, 1e-4);
    let shell_fade = smoothstep(0.49, 0.36, h);

    var sigma_emit_total = 0.0;
    var sigma_abs_total = 0.0;
    var heat_weight = 0.0;

    for (var i = 0; i < count; i = i + 1) {
      if ((hit_mask & (1u << u32(i))) == 0u) {
        continue;
      }
      let reg = activity.regions[i];
      let arch_h = reg.arch_params.x;
      if (h > arch_h * 1.25 + 0.04) {
        continue;
      }

      let p_a = reg.pole_a.xyz;
      let p_b = reg.pole_b.xyz;
      let mid = normalize(p_a + p_b + vec3f(1e-5));
      let hemi = dot(n_dir, mid);
      if (hemi < 0.52) {
        continue;
      }

      let sep_raw = p_b - p_a;
      let sep_perp = sep_raw - mid * dot(sep_raw, mid);
      let sep_dir = normalize(select(vec3f(1.0, 0.0, 0.0), sep_perp, dot(sep_perp, sep_perp) > 1e-6));
      let tan_dir = reg.sheet_axis.xyz;

      let u_sep = dot(n_dir, sep_dir);
      let v_tan = dot(n_dir, tan_dir);
      let r_local2 = u_sep * u_sep + v_tan * v_tan;
      if (r_local2 > 0.16) {
        continue;
      }
      let ang_fade = smoothstep(0.40, 0.22, sqrt(r_local2)) * smoothstep(0.52, 0.72, hemi);

      let twist = reg.arch_params.y;
      let eruption = reg.arch_params.z;
      let flare = reg.arch_params.w;
      let fil_den = reg.sheet_axis.w;

      // Strongly domain-warp coordinate frame so NO smooth cylindrical or ellipsoid boundaries ever appear
      let h_norm = clamp(h / max(arch_h, 0.02), 0.0, 1.35);
      let sweep_sign = select(-1.0, 1.0, (i & 1) == 0);
      let wind_sweep = eruption * pow(h_norm, 1.35) * 0.14 * sweep_sign;
      let warp_q = vec3f(u_sep * 2.4, h * 1.6 - t_flow * 0.35, v_tan * 2.4) + vec3f(f32(i) * 0.17);
      let w_vec = sample_lut(warp_q).rgb - vec3f(0.5);

      let u_local = u_sep + w_vec.x * (0.042 + 0.060 * h_norm) - sin(h_norm * twist * 2.2) * 0.018 - wind_sweep * 0.45;
      let v_local = v_tan + w_vec.z * (0.050 + 0.075 * h_norm) - wind_sweep;
      let h_warped = h + w_vec.y * (0.042 + 0.055 * eruption);

      // 1. Anchored undulating magnetic hedgerow / crisp disc H-alpha absorption filament sheet
      let arch_span = 0.20;
      let v_n = v_local / arch_span;
      let arch_top = arch_h * 0.58 * sqrt(max(0.0, 1.0 - v_n * v_n));
      let sheet_w = mix(0.0115, 0.0075, over_disc) + h_norm * mix(0.009, 0.006, over_disc);
      let arcade_env = exp(-(u_local * u_local) / (sheet_w * sheet_w))
        * smoothstep(arch_top + 0.020, arch_top * 0.22, h_warped)
        * smoothstep(-0.008, 0.012, h);

      // 2. Multi-strand bipolar magnetic coronal loop arcade spanning pole_a <-> pole_b
      let sep_half = max(0.045, length(sep_perp) * 0.5);
      let arc_u = clamp((u_sep / sep_half) * 0.5 + 0.5, 0.0, 1.0);
      let arc_sin = max(0.0, sin(3.14159265 * arc_u));
      let h_loop_outer = arch_h * (0.82 + 0.16 * eruption) * pow(arc_sin, 0.70);
      let h_loop_mid = arch_h * (0.58 + 0.10 * eruption) * pow(arc_sin, 0.74);
      let h_loop_inner = arch_h * (0.36 + 0.06 * eruption) * pow(arc_sin, 0.78);
      let d_arch = min(abs(h_warped - h_loop_outer), min(abs(h_warped - h_loop_mid), abs(h_warped - h_loop_inner)));
      let loop_ribbon = exp(-(d_arch * d_arch) / 0.00014)
        * exp(-(v_local * v_local) / (0.00036 + 0.00035 * h_norm))
        * smoothstep(0.02, 0.16, arc_sin)
        * smoothstep(-0.004, 0.010, h)
        * (0.85 + 0.75 * flare)
        * (1.0 - over_disc);

      // 3. Jagged braided tornadic column with swept feathered plume (zero cotton-cloud haze)
      let foot_sep = mix(0.052, 0.012, smoothstep(0.0, 0.65, h_norm));
      let braidy = sin(h_norm * 7.8 + f32(i) * 1.7) * 0.016;
      let plume_skew = max(0.0, h_norm - 0.35) * 0.085 * sweep_sign;
      let leg_w = 0.012 + 0.019 * pow(h_norm, 1.10);
      let leg_a = exp(-(pow(u_local - foot_sep - braidy, 2.0) + pow(v_local - plume_skew + braidy * 0.6, 2.0)) / (leg_w * leg_w));
      let leg_b = exp(-(pow(u_local + foot_sep + braidy, 2.0) + pow(v_local - plume_skew * 0.7 - braidy * 0.6, 2.0)) / (leg_w * leg_w));

      // Diagonal swept coronal-jet streamer shooting out past the tornadic crown
      let stream_u = u_local - 0.04 * sweep_sign * h_norm;
      let stream_v = v_local - 0.16 * sweep_sign * pow(h_norm, 0.9);
      let stream_h = abs(h_warped - arch_h * 0.56 - (v_tan * sweep_sign) * 0.65);
      let streamer_env = exp(-(stream_h * stream_h) / 0.0032)
        * exp(-(stream_u * stream_u) / 0.0055)
        * smoothstep(0.28, 0.05, abs(stream_v))
        * smoothstep(0.20, 0.78, eruption)
        * 0.85;

      let limb_only_plume = max(max(leg_a, leg_b) * (0.18 + 0.82 * eruption), streamer_env)
        * smoothstep(arch_h * 1.18, arch_h * 0.18, h_warped)
        * smoothstep(-0.005, 0.012, h)
        * (1.0 - over_disc);

      let shape_env = max(max(arcade_env, limb_only_plume), loop_ribbon) * ang_fade * shell_fade;
      if (shape_env < 0.012) {
        continue;
      }

      // High-frequency tornadic shredded fibers + longitudinal coronal-loop striations stretched along flow
      let q_fib = vec3f(
        u_local * 4.2 + sin(h_norm * 6.0 + f32(i)) * 0.14,
        h * 1.15 - t_flow * 0.85,
        v_local * 3.8,
      ) + vec3f(f32(i) * 0.193);
      let lut_a = sample_lut(q_fib * 1.15);
      let q_warp = q_fib * 1.9 + (lut_a.rgb - vec3f(0.5)) * 0.45;
      let lut_b = sample_lut(q_warp);
      let lut_c = sample_lut(q_fib * 3.8 + (lut_b.rgb - vec3f(0.5)) * 0.30);

      let q_loop = vec3f(arc_u * 2.2 - t_flow * 1.35, d_arch * 24.0, v_local * 20.0) + vec3f(f32(i) * 0.27);
      let loop_strand = sample_lut(q_loop).b;

      // Crisp sculpted tendril carve (zero cotton clouds; preserves fiery magnetic loop strands)
      let raw_fib = lut_b.b * 0.48 + lut_c.b * 0.34 + lut_a.b * 0.18;
      let loop_mix = clamp(loop_ribbon / max(shape_env, 1e-4), 0.0, 1.0);
      let fiber_signal = mix(raw_fib, loop_strand * 0.78 + raw_fib * 0.22, loop_mix * 0.75);
      let carve = pow(smoothstep(0.36, 0.76, fiber_signal + (shape_env - 0.46) * 0.34), 1.30);
      let streak_core = pow(smoothstep(0.30, 0.84, fiber_signal), 1.42);
      let density = shape_env * carve * (0.42 + 1.30 * streak_core) * (0.85 + 0.85 * fil_den);

      let dark_knot = smoothstep(0.42, 0.92, lut_a.g) * (1.0 - 0.45 * flare);
      let ridge_heat = smoothstep(0.45, 0.0, h_norm) * 0.40
        + smoothstep(0.36, 0.86, fiber_signal) * (0.64 + 0.68 * flare)
        + loop_mix * 0.32;

      // Over the bright disc, prominences/filaments stay pure crisp dark H-alpha absorption (no yellow smear)
      let disc_emit_atten = 1.0 - over_disc;
      let disc_abs_boost = mix(1.0, 1.45, over_disc);
      sigma_abs_total = sigma_abs_total + density * (12.5 + 8.5 * dark_knot) * disc_abs_boost;
      sigma_emit_total = sigma_emit_total + density * (12.0 + 15.5 * ridge_heat + 6.5 * flare) * disc_emit_atten;
      heat_weight = max(heat_weight, clamp(ridge_heat * 0.92 + flare * 0.48 - dark_knot * 0.24, 0.0, 1.0));
    }

    if (sigma_emit_total > 0.005 || sigma_abs_total > 0.005) {
      let step_col = mix(
        mix(cool_skirt, mid_amber, smoothstep(0.15, 0.55, heat_weight)),
        thread_hot,
        smoothstep(0.55, 0.98, heat_weight),
      );
      let step_emit = 1.0 - exp(-sigma_emit_total * dt);
      let step_trans = exp(-(sigma_abs_total + sigma_emit_total * 0.24) * dt);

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
