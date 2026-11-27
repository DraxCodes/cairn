// Living Star Surface, Bristling Spicule Horizon & Coherent Coronal-Rain Pipelines.
//
// Group 0: `Scene` uniform (matches `scene.wgsl`).
// Group 1: shared `noise_lut` 128^3 3D volume texture.
// Group 2: live compute `star_surface_cube` (1024^2 x 6), `star_field_cube` (512^2 x 6), and `StarActivityUniform`.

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

@group(0) @binding(0) var<uniform> scene: Scene;
@group(1) @binding(0) var noise_lut: texture_3d<f32>;
@group(1) @binding(1) var noise_sampler: sampler;
@group(2) @binding(0) var star_surface_cube: texture_cube<f32>;
@group(2) @binding(1) var star_field_cube: texture_cube<f32>;
@group(2) @binding(2) var star_cube_sampler: sampler;
@group(2) @binding(3) var<uniform> activity: StarActivityUniform;

fn star_to_local(v: vec3f, spin: f32) -> vec3f {
  let cs = cos(-spin);
  let ss = sin(-spin);
  return vec3f(cs * v.x + ss * v.z, v.y, -ss * v.x + cs * v.z);
}

fn star_to_world(v: vec3f, spin: f32) -> vec3f {
  let cs = cos(spin);
  let ss = sin(spin);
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

// Spectral chromosphere palette calibrated under AgX Punchy:
// Rich golden-amber H-alpha chromosphere on G/K stars; crimson-orange on M-dwarfs;
// icy blue-white on B/O stars.
fn chromosphere_palette(temp_k: f32) -> vec3f {
  let planck = star_planck_rgb(temp_k);
  let solar_band = exp(-pow((temp_k - 5750.0) / 1450.0, 2.0));
  let k_band = exp(-pow((temp_k - 4100.0) / 1100.0, 2.0));
  let rich_solar = vec3f(1.0, 0.36, 0.045);
  let rich_k = vec3f(1.0, 0.24, 0.025);
  var col = mix(planck, rich_solar, solar_band * 0.78);
  col = mix(col, rich_k, k_band * 0.55);
  return col;
}

fn star_limb_darkening(mu: f32, temp_k: f32) -> vec3f {
  let one_m = clamp(1.0 - mu, 0.0, 1.0);
  let hot_t = clamp((temp_k - 6200.0) / 6000.0, 0.0, 1.0);
  let u1 = mix(vec3f(0.42, 0.56, 0.74), vec3f(0.28, 0.36, 0.48), hot_t);
  let u2 = mix(vec3f(0.20, 0.22, 0.20), vec3f(0.16, 0.16, 0.16), hot_t);
  return max(vec3f(0.14), vec3f(1.0) - u1 * one_m - u2 * (one_m * one_m));
}

fn star_lut(p: vec3f) -> vec4f {
  return textureSampleLevel(noise_lut, noise_sampler, fract(p), 0.0);
}

// Returns vec3f(phaseA, phaseB, triangleBlendWeight) with wrapped f32-safe phases.
fn dual_phase(t: f32) -> vec3f {
  let pa = fract(t);
  return vec3f(pa, fract(t + 0.5), abs(2.0 * pa - 1.0));
}

fn sample_granulation(p: vec3f, ph: vec3f) -> f32 {
  let g0 = star_lut(p * 28.0 + vec3f(0.0, ph.x * 0.28, ph.x * 0.14)).g;
  let g1 = star_lut(p * 28.0 + vec3f(0.0, ph.y * 0.28, ph.y * 0.14) + vec3f(0.37)).g;
  return mix(g0, g1, ph.z);
}

// ============================================================================
// 1. Living 3D Star Core (`1024^2 x 6` magnetic-LIC cubemap + stratified 3D depth)
// ============================================================================

struct StarSurfaceOut {
  @builtin(position) position: vec4f,
  @location(0) local_pos: vec3f,
  @location(1) world_normal: vec3f,
  @location(2) world_pos: vec3f,
};

@vertex
fn vs_star_surface(
  @location(0) local: vec3f,
  @location(1) local_normal: vec3f,
) -> StarSurfaceOut {
  let world = scene.star_center.xyz + local * scene.star_color.w;
  var out: StarSurfaceOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.local_pos = local;
  out.world_normal = normalize(local_normal);
  out.world_pos = world;
  return out;
}

@fragment
fn fs_star_surface(in: StarSurfaceOut) -> @location(0) vec4f {
  // Physical differential rotation angle computed in f64 on CPU and wrapped to [0, 2*pi).
  let spin = scene.camera_forward.w;
  let rot_n = normalize(star_to_local(normalize(in.local_pos), spin));
  // Compute derivatives strictly in uniform control flow prior to any conditional discard.
  let dpdx_n = dpdx(rot_n);
  let dpdy_n = dpdy(rot_n);

  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.45, 0.75, scene.lod_meta.x)) * exit_vis;
  if (fade <= 0.01) {
    discard;
  }

  let world_n = normalize(in.world_normal);
  let to_eye = normalize(-in.world_pos);
  let mu = clamp(dot(world_n, to_eye), 0.0, 1.0);
  let v_local = normalize(star_to_local(to_eye, spin));
  let v_tan = v_local - rot_n * dot(v_local, rot_n);
  let v_tan_len = length(v_tan);
  let p_scale = 1.0 / max(mu, 0.24);
  let v_step = select(
    vec3f(0.0),
    (v_tan / max(v_tan_len, 1e-6)) * min(v_tan_len * p_scale, 2.2),
    v_tan_len > 1e-5,
  );

  // Wrapped f32-safe native-FPS fluid plasma clock
  let t_fluid = scene.star_info.y;

  let field0 = textureSampleLevel(star_field_cube, star_cube_sampler, rot_n, 0.0);
  let b_tan = normalize(field0.rgb * 2.0 - vec3f(1.0) + vec3f(1e-5));

  // --- Stratum 1: Wilson-Depression Sunspot Cavity (`z = -0.0095 R .. 0`) ---
  var n_floor = rot_n;
  var cav_d = field0.a;
  var wall_shade = 1.0;
  var evershed = 0.0;

  if (cav_d > 0.015) {
    let max_cav = 0.0125;
    var lo_h = 0.0;
    var hi_h = 1.0;
    var prev_h = 0.0;
    var prev_d = cav_d;
    var hit = false;
    for (var s = 1; s <= 8; s = s + 1) {
      let ray_h = f32(s) * 0.125;
      let q_cav = normalize(rot_n - v_step * (ray_h * max_cav));
      let d_here = textureSampleLevel(star_field_cube, star_cube_sampler, q_cav, 0.0).a;
      if (d_here <= ray_h) {
        lo_h = prev_h;
        hi_h = ray_h;
        hit = true;
        break;
      }
      prev_h = ray_h;
      prev_d = d_here;
    }
    var hit_h = prev_h;
    if (hit) {
      // 2-step binary refinement removes all step-contour banding on small oblique pores
      for (var b = 0; b < 2; b = b + 1) {
        let mid_h = 0.5 * (lo_h + hi_h);
        let q_mid = normalize(rot_n - v_step * (mid_h * max_cav));
        let d_mid = textureSampleLevel(star_field_cube, star_cube_sampler, q_mid, 0.0).a;
        if (d_mid <= mid_h) {
          hi_h = mid_h;
        } else {
          lo_h = mid_h;
        }
      }
      hit_h = 0.5 * (lo_h + hi_h);
    } else {
      hit_h = prev_d;
    }
    n_floor = normalize(rot_n - v_step * (hit_h * max_cav));
    cav_d = textureSampleLevel(star_field_cube, star_cube_sampler, n_floor, 0.0).a;

    // Symmetric central-difference gradient of cavity depth for unbiased inward radial & wall normal
    let up_ref = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(n_floor.y) < 0.9);
    let t1 = normalize(cross(up_ref, n_floor));
    let t2 = cross(n_floor, t1);
    let eps = 0.0050;
    let d1p = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor + t1 * eps), 0.0).a;
    let d1m = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor - t1 * eps), 0.0).a;
    let d2p = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor + t2 * eps), 0.0).a;
    let d2m = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor - t2 * eps), 0.0).a;
    let grad_tan = t1 * ((d1p - d1m) / (2.0 * eps)) + t2 * ((d2p - d2m) / (2.0 * eps));

    let wall_n = normalize(n_floor + grad_tan * 0.042);
    let wall_mu = clamp(dot(wall_n, v_local), 0.08, 1.0);
    wall_shade = clamp(pow(wall_mu / max(mu, 0.16), 0.72), 0.54, 1.50);

    // Native-FPS radial penumbral Evershed outflow streaming outward from the umbra
    let grad_len = length(grad_tan);
    let rad_in = select(b_tan, grad_tan / max(grad_len, 1e-5), grad_len > 1e-4);
    let ev = dual_phase(t_fluid * 0.24);
    let q_ev0 = normalize(n_floor + rad_in * ((ev.x - 0.5) * 0.018));
    let q_ev1 = normalize(n_floor + rad_in * ((ev.y - 0.5) * 0.018));
    let ev_s0 = star_lut(rad_in * 3.6 + q_ev0 * 14.0).a;
    let ev_s1 = star_lut(rad_in * 3.6 + q_ev1 * 14.0 + vec3f(0.41)).a;
    evershed = mix(ev_s0, ev_s1, ev.z);
  }

  // --- Stratum 2: Boiling Photospheric Granulation Floor (`z = 0`, at `n_floor`) ---
  let ph_boil = dual_phase(t_fluid * 0.16);
  let cell_dome = sample_granulation(n_floor, ph_boil);

  let turb0 = star_lut(n_floor * 64.0 - vec3f(ph_boil.x * 0.34, 0.0, ph_boil.x * 0.18)).a;
  let turb1 = star_lut(n_floor * 64.0 - vec3f(ph_boil.y * 0.34, 0.0, ph_boil.y * 0.18) + vec3f(0.53)).a;
  let cell_fine = mix(turb0, turb1, ph_boil.z);

  let n_gshift = normalize(n_floor + v_step * 0.0022);
  let gran_s = sample_granulation(n_gshift, ph_boil);
  let gran_relief = clamp(1.0 + (cell_dome - gran_s) * 2.1 * (1.0 - mu * 0.55), 0.72, 1.32);
  let gran_cell = smoothstep(0.24, 0.82, clamp(cell_dome * 0.72 + cell_fine * 0.28, 0.0, 1.0));

  // --- Stratum 3: Elevated Translucent Chromospheric Fibril Canopy (`+0.0045 R` & `+0.0095 R`) ---
  let ph_fib = dual_phase(t_fluid * 0.18);
  let wave_p = fract(t_fluid * 0.22) * 6.2831853;
  let b_perp_sway = cross(rot_n, b_tan);
  let sway = b_perp_sway * (sin(wave_p + star_lut(rot_n * 18.0).r * 6.2831853) * 0.0018);

  let n_mid = normalize(rot_n + v_step * 0.0045 + b_tan * 0.0015 + sway * 0.5);
  let q_mid_a = normalize(n_mid + b_tan * ((ph_fib.x - 0.5) * 0.0075));
  let q_mid_b = normalize(n_mid + b_tan * ((ph_fib.y - 0.5) * 0.0075));
  let surf_mid = mix(
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_mid_a, dpdx_n, dpdy_n),
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_mid_b, dpdx_n, dpdy_n),
    ph_fib.z,
  );

  let n_top = normalize(rot_n + v_step * 0.0095 + b_tan * 0.0030 + sway);
  let q_top_a = normalize(n_top + b_tan * ((ph_fib.x - 0.5) * 0.0105));
  let q_top_b = normalize(n_top + b_tan * ((ph_fib.y - 0.5) * 0.0105));
  let surf_top = mix(
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_top_a, dpdx_n, dpdy_n),
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_top_b, dpdx_n, dpdy_n),
    ph_fib.z,
  );

  // --- Stratum 4: Elevated Floating H-alpha Solar Filaments (`+0.0135 R`) + Radial Base Shadow ---
  let n_fil_top = normalize(rot_n + v_step * 0.0135 + sway * 1.3);
  let fil_top = textureSampleGrad(star_surface_cube, star_cube_sampler, n_fil_top, dpdx_n, dpdy_n).b;
  let fil_shadow = textureSampleGrad(
    star_surface_cube,
    star_cube_sampler,
    n_floor,
    dpdx_n,
    dpdy_n,
  ).b;

  let micro_grain = 0.86 + 0.28 * star_lut(rot_n * 38.0 + vec3f(0.0, ph_fib.x * 0.35, 0.0)).g;
  let fib_mid = surf_mid.r * mix(1.0, micro_grain, smoothstep(0.06, 0.45, surf_mid.r));
  let fib_top = surf_top.r * mix(1.0, micro_grain, smoothstep(0.06, 0.45, surf_top.r));
  let b_mag = max(surf_mid.a, surf_top.a);

  let temp_k = max(scene.star_info.x, 1800.0);
  let base_chromo = chromosphere_palette(temp_k);
  let hot_t = clamp((temp_k - 6800.0) / 7000.0, 0.0, 1.0);

  let dark_trough = mix(base_chromo * vec3f(0.30, 0.13, 0.03), base_chromo * 0.25, hot_t);
  let bright_crest = mix(base_chromo * vec3f(1.42, 1.18, 0.85), base_chromo * 1.28, hot_t);
  let flare_hot = mix(vec3f(2.4, 1.45, 0.42), vec3f(1.6, 1.9, 2.5), hot_t);

  // Photosphere granulation + Wilson-depression penumbral wall + cool umbral bowl
  let gran_dark = mix(base_chromo * vec3f(0.34, 0.14, 0.03), base_chromo * 0.28, hot_t);
  let gran_bright = mix(base_chromo * vec3f(1.38, 1.12, 0.74), base_chromo * 1.24, hot_t);
  var floor_col = mix(gran_dark, gran_bright, gran_cell) * gran_relief;

  let pen_zone = smoothstep(0.03, 0.18, cav_d) * (1.0 - smoothstep(0.56, 0.80, cav_d));
  let umbra_zone = smoothstep(0.52, 0.82, cav_d);
  let ev_fil = smoothstep(0.24, 0.78, evershed);
  let pen_col = mix(base_chromo * vec3f(0.22, 0.09, 0.02), gran_bright * 0.90, ev_fil) * wall_shade;
  floor_col = mix(floor_col, pen_col, pen_zone);

  let umbra_dot = smoothstep(0.68, 0.94, cell_fine) * 0.038;
  let umbra_col = base_chromo * (0.008 + umbra_dot);
  floor_col = mix(floor_col, umbra_col, umbra_zone);

  // Elevated chromospheric fibril canopy with self-shadowing over boiling photosphere floor
  let chromo_fib = clamp(fib_mid * 0.46 + fib_top * 0.54, 0.0, 1.0);
  let shadow_cast = clamp(1.0 - max(0.0, fib_top - fib_mid) * 0.58, 0.54, 1.0);
  let canopy_col = mix(dark_trough, bright_crest, chromo_fib) * (0.28 + 0.94 * chromo_fib) * shadow_cast;
  let spot_clear = 1.0 - smoothstep(0.18, 0.58, cav_d);
  let canopy_alpha = clamp(0.46 + 0.46 * chromo_fib, 0.0, 0.92) * spot_clear;
  let stratified = mix(floor_col, canopy_col, canopy_alpha);

  let plage = max(surf_mid.g, surf_top.g * 0.88) * (1.0 - umbra_zone * 0.92);
  let limb = star_limb_darkening(mu, temp_k);
  let shaded = stratified * (1.0 - 0.34 * fil_shadow);
  let absorbed = shaded * (1.0 - 0.88 * fil_top);
  let lit_core = absorbed + flare_hot * (plage * (1.15 + 0.75 * activity.meta1.z));

  // Crisp bright chromospheric horizon ring where the spicule carpet emerges
  let one_minus_mu = clamp(1.0 - mu, 0.0, 1.0);
  let limb_bright = pow(one_minus_mu, 5.2) * (0.65 + 0.45 * b_mag + 0.25 * plage);
  let hdr_col = lit_core * limb * 1.24 + base_chromo * vec3f(1.4, 1.05, 0.65) * limb_bright * 1.35;

  return vec4f(max(hdr_col, vec3f(0.0)), fade);
}

// ============================================================================
// 2. Raymarched Chromospheric Spicule Horizon Shell (`1.000 R -> 1.032 R`)
// ============================================================================

struct SpiculeOut {
  @builtin(position) position: vec4f,
  @location(0) world_pos: vec3f,
};

@vertex
fn vs_star_spicules(@location(0) local: vec3f) -> SpiculeOut {
  let spicule_r = 1.046;
  let world = scene.star_center.xyz + local * (scene.star_color.w * spicule_r);
  var out: SpiculeOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.world_pos = world;
  return out;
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

@fragment
fn fs_star_spicules(in: SpiculeOut) -> @location(0) vec4f {
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.32, 0.62, scene.lod_meta.x)) * exit_vis;
  if (fade <= 0.01) {
    discard;
  }

  let core_r = max(scene.star_color.w, 1e-6);
  let spin = scene.camera_forward.w;
  let ro = star_to_local(-scene.star_center.xyz / core_r, spin);
  let rd = normalize(star_to_local(normalize(in.world_pos), spin));

  let outer_r = 1.0 + clamp(activity.meta1.x * 1.65, 0.026, 0.044);
  let outer_hit = intersect_sphere_origin(ro, rd, outer_r);
  if (outer_hit.y < 0.0 || outer_hit.x > outer_hit.y) {
    discard;
  }

  let impact = length(cross(ro, rd));
  if (impact < 0.990) {
    discard;
  }

  let inner_hit = intersect_sphere_origin(ro, rd, 0.9996);
  let t_start = max(0.0, outer_hit.x);
  var t_end = outer_hit.y;
  if (inner_hit.x > 0.0 && inner_hit.x < t_end) {
    t_end = inner_hit.x;
  }
  if (t_end <= t_start) {
    discard;
  }

  let steps = 12;
  let dt = (t_end - t_start) / f32(steps);
  let t_fluid = scene.star_info.y;
  let t_anim = fract(t_fluid * 0.065);
  let temp_k = max(scene.star_info.x, 1800.0);
  let base_chromo = chromosphere_palette(temp_k);

  var emit_acc = 0.0;
  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + 0.5) * dt;
    let p = ro + rd * t;
    let r = length(p);
    let h_norm = clamp((r - 1.0) / max(outer_r - 1.0, 1e-4), 0.0, 1.0);
    let n_dir = p / max(r, 1e-4);

    let field_s = textureSampleLevel(star_field_cube, star_cube_sampler, n_dir, 0.0);
    let surf_s = textureSampleLevel(star_surface_cube, star_cube_sampler, n_dir, 0.0);
    let b_tan = normalize(field_s.rgb * 2.0 - vec3f(1.0) + vec3f(1e-5));
    let n_tilted = normalize(n_dir + b_tan * (h_norm * 0.032 * (0.45 + surf_s.a)));

    // Crisp individually resolved glowing spicule grass tufts surging & retracting along the limb
    let cell_phase = star_lut(n_tilted * 11.0).r;
    let surge = 0.72 + 0.32 * sin(fract(t_fluid * 0.24 + cell_phase) * 6.2831853);
    let grass_a = star_lut(n_tilted * 18.0 - n_dir * (h_norm * 0.38 + t_anim)).a;
    let grass_b = star_lut(n_tilted * 38.0 + vec3f(0.19, 0.37, 0.53) - n_dir * fract(t_anim * 1.45)).b;
    let needle = pow(smoothstep(0.28, 0.76, grass_a * 0.55 + grass_b * 0.45), 1.42);
    let active_tall = (0.72 + 0.48 * surf_s.a) * surge;
    let height_cutoff = clamp((needle * active_tall - h_norm * 0.85) * 3.8, 0.0, 1.0);
    let base_rim = exp(-h_norm * 8.5);
    emit_acc = emit_acc + (height_cutoff * 1.85 + base_rim * 0.65) * dt;
  }

  let limb_col = mix(base_chromo * vec3f(1.55, 1.02, 0.38), vec3f(1.45, 1.10, 0.48), 0.25);
  let out_rgb = limb_col * emit_acc * 36.0 * fade;
  return vec4f(max(out_rgb, vec3f(0.0)), 0.0);
}

// ============================================================================
// 3. Coherent Flux-Tube Coronal Rain & Plasma Flow (`draw(6, 2048)`)
// ============================================================================

struct RainOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) tint_alpha: vec4f,
};

fn eval_dipole_arch_local(
  p_a: vec3f,
  p_b: vec3f,
  sheet_tan: vec3f,
  u: f32,
  arch_h: f32,
  twist: f32,
  lat_off: f32,
  eruption: f32,
) -> vec3f {
  let s_arc = sin(3.14159265 * clamp(u, 0.0, 1.0));
  let lerp_dir = normalize(mix(p_a, p_b, u) + sheet_tan * (lat_off + twist * 0.035 * sin(6.283185 * u)));
  let r = 0.998 + (arch_h * (0.72 + eruption * 0.25)) * pow(max(s_arc, 0.0), 0.78);
  return lerp_dir * r;
}

@vertex
fn vs_star_rain(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) instance_index: u32,
) -> RainOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let c = corners[vertex_index];

  let count = max(1u, min(u32(round(activity.meta0.x)), 12u));
  let reg_idx = instance_index % count;
  let tube_idx = (instance_index / count) % 8u;
  let reg = activity.regions[reg_idx];
  let flux = reg.pole_a.w;

  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.16, 0.42, scene.lod_meta.x)) * exit_vis * smoothstep(0.28, 0.65, flux);
  if (fade <= 0.01) {
    var hidden: RainOut;
    hidden.position = vec4f(2.0, 2.0, 0.0, 1.0);
    hidden.uv = c;
    hidden.tint_alpha = vec4f(0.0);
    return hidden;
  }

  // Group into 8 coherent nested magnetic flux tubes per active region
  let tube_seed = f32(reg_idx * 8u + tube_idx);
  let th0 = fract(sin(tube_seed * 19.31 + 0.71) * 43758.5453);
  let th1 = fract(sin(tube_seed * 73.17 + 3.19) * 28461.231);

  let fid = f32(instance_index);
  let h0 = fract(sin(fid * 12.9898 + 1.23) * 43758.5453);
  let h2 = fract(sin(fid * 37.719 + 9.12) * 19372.814);

  let anim_speed = 0.08 + 0.06 * th1 + reg.arch_params.z * 0.06;
  let u_raw = fract(h0 + scene.star_info.y * anim_speed * select(-1.0, 1.0, tube_idx < 4u));
  let u = mix(0.08, 0.92, u_raw);
  let lat_off = (th0 - 0.5) * 0.042 + (h2 - 0.5) * 0.008;
  let h_scale = 0.48 + 0.45 * th1;
  let arch_h = max(0.035, reg.arch_params.x * h_scale);

  let p_loc = eval_dipole_arch_local(
    reg.pole_a.xyz, reg.pole_b.xyz, reg.sheet_axis.xyz,
    u, arch_h, reg.arch_params.y, lat_off, reg.arch_params.z,
  );
  let p_next = eval_dipole_arch_local(
    reg.pole_a.xyz, reg.pole_b.xyz, reg.sheet_axis.xyz,
    min(0.99, u + 0.018), arch_h, reg.arch_params.y, lat_off, reg.arch_params.z,
  );

  let spin = scene.camera_forward.w;
  let core_r = scene.star_color.w;
  let w_pos = scene.star_center.xyz + star_to_world(p_loc, spin) * core_r;
  let w_dir = normalize(star_to_world(p_next - p_loc, spin) + vec3f(1e-5));
  let view_dir = normalize(-w_pos);
  let side_raw = cross(w_dir, view_dir);
  let side = normalize(select(scene.camera_right.xyz, side_raw, dot(side_raw, side_raw) > 1e-6));

  let streak_len = (0.007 + 0.011 * h0) * core_r;
  let streak_w = 0.00085 * core_r;
  let world_v = w_pos + w_dir * (c.x * streak_len) + side * (c.y * streak_w);

  let temp_k = max(scene.star_info.x, 1800.0);
  let rain_col = mix(chromosphere_palette(temp_k), vec3f(1.0, 0.84, 0.42), 0.35 + 0.35 * th1);
  let arc_vis = pow(sin(3.14159265 * u_raw), 2.15);

  var out: RainOut;
  out.position = scene.view_proj * vec4f(world_v, 1.0);
  out.uv = c;
  out.tint_alpha = vec4f(rain_col * (0.28 + 0.45 * reg.arch_params.w), fade * arc_vis * 0.72);
  return out;
}

@fragment
fn fs_star_rain(in: RainOut) -> @location(0) vec4f {
  let a = in.tint_alpha.w;
  if (a <= 0.01) {
    discard;
  }
  let r2 = dot(in.uv, in.uv);
  if (r2 >= 1.0) {
    discard;
  }
  let streak = exp(-in.uv.x * in.uv.x * 3.8) * exp(-in.uv.y * in.uv.y * 5.2);
  return vec4f(in.tint_alpha.rgb * streak * a, 0.0);
}
