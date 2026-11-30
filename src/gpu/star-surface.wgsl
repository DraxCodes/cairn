// Living Star Surface, Crisp Spicule Horizon & Coherent Coronal-Rain Pipelines.
//
// Group 0: `Scene` uniform (matches `scene.wgsl`).
// Group 1: shared `noise_lut` 128^3 3D volume texture.
// Group 2: `star_surface_cube` (1024^2 x 6 rgba16float), `star_field_cube` (512^2 x 6 rgba16float),
//          `StarActivityUniform`, and startup-baked `star_detail_lut` (128^3 rgba16float Voronoi + strands).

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

@group(0) @binding(0) var<uniform> scene: Scene;
@group(1) @binding(0) var noise_lut: texture_3d<f32>;
@group(1) @binding(1) var noise_sampler: sampler;
@group(2) @binding(0) var star_surface_cube: texture_cube<f32>;
@group(2) @binding(1) var star_field_cube: texture_cube<f32>;
@group(2) @binding(2) var star_cube_sampler: sampler;
@group(2) @binding(3) var<uniform> activity: StarActivityUniform;
@group(2) @binding(4) var star_detail_lut: texture_3d<f32>;
@group(2) @binding(5) var star_detail_sampler: sampler;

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

const PULSAR_MAG_AXIS = vec3f(0.4616, 0.8429, 0.2764);

fn pulsar_spin_angle(spin: f32, t_fluid: f32) -> f32 {
  return spin + t_fluid * 2.2;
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

// H-alpha / chromosphere plasma palette for spicules, fibrils, and active flare ribbons.
fn chromosphere_palette(temp_k: f32) -> vec3f {
  let planck = star_planck_rgb(temp_k);
  let solar_band = exp(-pow((temp_k - 5750.0) / 1450.0, 2.0));
  let k_band = exp(-pow((temp_k - 4100.0) / 1100.0, 2.0));
  let rich_solar = vec3f(1.0, 0.30, 0.045);
  let rich_k = vec3f(1.0, 0.22, 0.025);
  var col = mix(planck, rich_solar, solar_band * 0.82);
  col = mix(col, rich_k, k_band * 0.58);
  return col;
}

fn star_limb_darkening(mu: f32, temp_k: f32) -> vec3f {
  let one_m = clamp(1.0 - mu, 0.0, 1.0);
  let hot_t = clamp((temp_k - 6200.0) / 6000.0, 0.0, 1.0);
  let u1 = mix(vec3f(0.36, 0.56, 0.76), vec3f(0.68, 0.48, 0.22), hot_t);
  let u2 = mix(vec3f(0.26, 0.26, 0.22), vec3f(0.24, 0.22, 0.14), hot_t);
  return max(vec3f(0.10), vec3f(1.0) - u1 * one_m - u2 * (one_m * one_m));
}

const M_COARSE = mat3x3f(
  vec3f( 0.80, -0.48,  0.36),
  vec3f( 0.60,  0.64, -0.48),
  vec3f( 0.00,  0.60,  0.80),
);

const M_FINE = mat3x3f(
  vec3f( 0.36,  0.80, -0.48),
  vec3f(-0.48,  0.60,  0.64),
  vec3f( 0.80,  0.00,  0.60),
);

fn star_lut(p: vec3f) -> vec4f {
  return textureSampleLevel(noise_lut, noise_sampler, fract(p), 0.0);
}

fn sample_detail(p: vec3f) -> vec4f {
  return textureSampleLevel(star_detail_lut, star_detail_sampler, fract(p), 0.0);
}

// Returns vec3f(phaseA, phaseB, triangleBlendWeight) with wrapped f32-safe phases.
fn dual_phase(t: f32) -> vec3f {
  let pa = fract(t);
  return vec3f(pa, fract(t + 0.5), abs(2.0 * pa - 1.0));
}

fn sample_polygonal_granulation(p: vec3f, ph: vec3f, gran_freq: f32) -> f32 {
  let fine_freq = gran_freq * 1.375;
  let meso_freq = max(gran_freq * 0.3125, 1.25);
  let pc = M_COARSE * p;
  let pf = M_FINE * p;
  let d0 = sample_detail(pc * gran_freq + vec3f(0.0, ph.x * 0.18, ph.x * 0.11));
  let d1 = sample_detail(pc * gran_freq + vec3f(0.0, ph.y * 0.18, ph.y * 0.11) + vec3f(0.37, 0.19, 0.53));
  let coarse = mix(d0.r, d1.r, ph.z);

  let f0 = sample_detail(pf * fine_freq - vec3f(ph.x * 0.14, 0.0, ph.x * 0.19)).g;
  let f1 = sample_detail(pf * fine_freq - vec3f(ph.y * 0.14, 0.0, ph.y * 0.19) + vec3f(0.41, 0.61, 0.17)).g;
  let fine = mix(f0, f1, ph.z);

  let meso = star_lut(p * meso_freq + vec3f(ph.x * 0.06, 0.0, 0.0)).r;
  let combined = coarse * 0.56 + fine * 0.28 + meso * 0.16;
  return smoothstep(0.18, 0.88, clamp(combined, 0.0, 1.0));
}

fn ign_jitter(frag_xy: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(frag_xy, vec2f(0.06711056, 0.00583715))));
}

// ============================================================================
// 1. Living 3D Star Core (Analytical Sphere Silhouette + True HDR Photosphere)
// ============================================================================

struct StarSurfaceOut {
  @builtin(position) position: vec4f,
  @location(0) world_pos: vec3f,
};

struct StarSurfaceFragOut {
  @location(0) color: vec4f,
  @builtin(frag_depth) depth: f32,
};

@vertex
fn vs_star_surface(
  @location(0) local: vec3f,
  @location(1) local_normal: vec3f,
) -> StarSurfaceOut {
  // Back-face culled 1.015 R proxy icosphere; fragment computes exact analytical r = 1.0 sphere.
  let world = scene.star_center.xyz + local * (scene.star_color.w * 1.015);
  var out: StarSurfaceOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.world_pos = world;
  return out;
}

@fragment
fn fs_star_surface(in: StarSurfaceOut) -> StarSurfaceFragOut {
  let core_r = max(scene.star_color.w, 1e-6);
  let oblateness = clamp(activity.meta3.z, 0.72, 1.0);
  let inv_scale = vec3f(1.0, 1.0 / oblateness, 1.0);
  let ro = -scene.star_center.xyz / core_r;
  let rd = normalize(in.world_pos);
  let ro_s = ro * inv_scale;
  let rd_s = rd * inv_scale;
  let a_ray = max(dot(rd_s, rd_s), 1e-6);
  let b_ray = dot(ro_s, rd_s);
  let c_ray = dot(ro_s, ro_s) - 1.0;
  let disc = b_ray * b_ray - a_ray * c_ray;
  let t_hit = max(0.0, (-b_ray - sqrt(max(disc, 0.0))) / a_ray);
  let hit_pos_rel = ro + rd * t_hit;
  let hit_raw = hit_pos_rel * inv_scale;
  let hit_unit = normalize(select(vec3f(0.0, 1.0, 0.0), hit_raw, dot(hit_raw, hit_raw) > 1e-8));
  let geom_normal = normalize(hit_unit * inv_scale);

  // Physical differential rotation angle computed in f64 on CPU and wrapped to [0, 2*pi).
  let spin = scene.camera_forward.w;
  let rot_n = normalize(star_to_local(hit_unit, spin));
  // Compute derivatives strictly in uniform control flow prior to any conditional discard.
  let dpdx_n = dpdx(rot_n);
  let dpdy_n = dpdy(rot_n);
  let px_footprint = length(dpdx_n) + length(dpdy_n);

  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.45, 0.75, scene.lod_meta.x)) * exit_vis;
  if (disc < 0.0 || fade <= 0.01) {
    discard;
  }

  let hit_world = scene.star_center.xyz + hit_pos_rel * core_r;
  let hit_clip = scene.view_proj * vec4f(hit_world, 1.0);
  let out_depth = clamp(hit_clip.z / max(hit_clip.w, 1e-6), 0.0, 1.0);

  let to_eye = -rd;
  let mu = clamp(dot(geom_normal, to_eye), 0.0, 1.0);
  let v_local = normalize(star_to_local(to_eye, spin));
  let v_tan = v_local - rot_n * dot(v_local, rot_n);
  let v_tan_len = length(v_tan);
  let p_scale = 1.0 / max(mu, 0.24);
  let v_step = select(
    vec3f(0.0),
    (v_tan / max(v_tan_len, 1e-6)) * min(v_tan_len * p_scale, 2.2),
    v_tan_len > 1e-5,
  );

  // Wrapped f32-safe native-FPS fluid plasma clock + spectral morphology parameters
  let t_fluid = scene.star_info.y;
  let gran_freq = max(activity.meta2.x, 1.5);
  let conv_contrast = clamp(activity.meta2.y, 0.04, 1.6);
  let spot_supp = clamp(activity.meta2.z, 0.0, 1.0);
  let limb_soft = clamp(activity.meta2.w, 0.0, 0.6);
  let wind_style = clamp(activity.meta3.x, 0.0, 1.0);

  let field0 = textureSampleLevel(star_field_cube, star_cube_sampler, rot_n, 0.0);
  let b_tan = normalize(field0.rgb * 2.0 - vec3f(1.0) + vec3f(1e-5));

  // --- Stratum 1: 16-bit Wilson-Depression Sunspot Cavity (`z = -0.011 R .. 0`) ---
  var n_floor = rot_n;
  var cav_d = field0.a * (1.0 - spot_supp);
  var wall_shade = 1.0;
  var evershed = 0.0;
  var rad_in = b_tan;

  if (cav_d > 0.012) {
    let max_cav = 0.0110;
    var lo_h = 0.0;
    var hi_h = 1.0;
    var prev_h = 0.0;
    var prev_d = cav_d;
    var hit = false;
    for (var s = 1; s <= 8; s = s + 1) {
      let ray_h = f32(s) * 0.125;
      let q_cav = normalize(rot_n - v_step * (ray_h * max_cav));
      let d_here = textureSampleLevel(star_field_cube, star_cube_sampler, q_cav, 0.0).a * (1.0 - spot_supp);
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
      for (var b = 0; b < 2; b = b + 1) {
        let mid_h = 0.5 * (lo_h + hi_h);
        let q_mid = normalize(rot_n - v_step * (mid_h * max_cav));
        let d_mid = textureSampleLevel(star_field_cube, star_cube_sampler, q_mid, 0.0).a * (1.0 - spot_supp);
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
    cav_d = textureSampleLevel(star_field_cube, star_cube_sampler, n_floor, 0.0).a * (1.0 - spot_supp);

    // Symmetric central-difference gradient on smooth rgba16float cavity depth
    let up_ref = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(n_floor.y) < 0.9);
    let t1 = normalize(cross(up_ref, n_floor));
    let t2 = cross(n_floor, t1);
    let eps = 0.0040;
    let d1p = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor + t1 * eps), 0.0).a * (1.0 - spot_supp);
    let d1m = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor - t1 * eps), 0.0).a * (1.0 - spot_supp);
    let d2p = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor + t2 * eps), 0.0).a * (1.0 - spot_supp);
    let d2m = textureSampleLevel(star_field_cube, star_cube_sampler, normalize(n_floor - t2 * eps), 0.0).a * (1.0 - spot_supp);
    let grad_tan = t1 * ((d1p - d1m) / (2.0 * eps)) + t2 * ((d2p - d2m) / (2.0 * eps));

    let wall_n = normalize(n_floor + grad_tan * 0.036);
    let wall_mu = clamp(dot(wall_n, v_local), 0.12, 1.0);
    wall_shade = clamp(pow(wall_mu / max(mu, 0.18), 0.65), 0.64, 1.38);

    // Radial penumbral spokes + Evershed plasma outflow streaming outward from umbra
    let grad_len = length(grad_tan);
    rad_in = select(b_tan, grad_tan / max(grad_len, 1e-5), grad_len > 1e-4);
    let ev = dual_phase(t_fluid * 0.22);
    let q_ev0 = normalize(n_floor + rad_in * ((ev.x - 0.5) * 0.014));
    let q_ev1 = normalize(n_floor + rad_in * ((ev.y - 0.5) * 0.014));
    let ev_s0 = sample_detail(rad_in * 4.5 + q_ev0 * 18.0).b;
    let ev_s1 = sample_detail(rad_in * 4.5 + q_ev1 * 18.0 + vec3f(0.41)).b;
    evershed = mix(ev_s0, ev_s1, ev.z);
  }

  // --- Stratum 2: True-Color Convective / Radiative Photosphere Across All Spectral Classes ---
  let ph_boil = dual_phase(t_fluid * 0.14);
  let raw_gran = sample_polygonal_granulation(n_floor, ph_boil, gran_freq);
  let detail_aa = 1.0 - smoothstep(0.0025, 0.018, px_footprint);
  let contrast_gran = clamp(0.62 + (raw_gran - 0.56) * conv_contrast, 0.04, 1.0);
  let gran_val = mix(0.64, contrast_gran, 0.30 + 0.70 * detail_aa);

  let micro_turb = sample_detail(n_floor * (gran_freq * 2.1) + vec3f(0.0, ph_boil.x * 0.22, 0.0)).a;
  let n_gshift = normalize(n_floor + v_step * 0.0014);
  let gran_s = sample_polygonal_granulation(n_gshift, ph_boil, gran_freq);
  let relief_amp = clamp(conv_contrast, 0.15, 1.35);
  let gran_relief = clamp(1.0 + (raw_gran - gran_s) * 1.40 * relief_amp * detail_aa * (1.0 - mu * 0.55), 0.78, 1.26);

  let temp_k = max(scene.star_info.x, 1200.0);
  let pole_t = pow(abs(hit_unit.y), 1.35);
  let von_zeipel = mix(1.0 - (1.0 - oblateness) * 1.15, 1.0 + (1.0 - oblateness) * 1.65, pole_t);
  let temp_pole = temp_k * mix(1.0 - (1.0 - oblateness) * 0.95, 1.0 + (1.0 - oblateness) * 0.85, pole_t);
  let temp_local = temp_pole * mix(1.0 - 0.16 * clamp(conv_contrast, 0.1, 1.25), 1.0 + 0.08 * clamp(conv_contrast, 0.1, 1.25), gran_val);
  let photosphere_rgb = star_planck_rgb(temp_local);
  let hot_t = clamp((temp_k - 6800.0) / 7000.0, 0.0, 1.0);
  let rsg_w = clamp((conv_contrast - 1.16) / 0.30, 0.0, 1.0) * smoothstep(4200.0, 3200.0, temp_k);
  let brown_w = smoothstep(2450.0, 1700.0, temp_k);

  // Calibrated HDR range for AgX Punchy: blazing white-gold centers + warm honey-amber lanes for Sol/F/G/K/M,
  // sapphire-cerulean depth for O/B/A (avoiding white-out), molten tangerine-over-crimson for RSGs,
  // and dark silicate cloud decks over crimson cracks for brown dwarfs.
  let lane_tint = mix(vec3f(1.0, 0.34, 0.045), vec3f(1.0, 0.18, 0.015), smoothstep(5600.0, 3400.0, temp_k));
  let warm_photosphere = mix(lane_tint, photosphere_rgb, smoothstep(0.16, 0.74, gran_val));
  let peak_lum = mix(2.75, 4.15, smoothstep(3500.0, 5800.0, temp_k));
  let solar_lum = mix(1.05, peak_lum, pow(gran_val, 1.12)) * gran_relief;

  let hot_rgb = mix(star_planck_rgb(temp_pole), vec3f(0.30, 0.56, 1.0), 0.38 * wind_style);
  let hot_lum = mix(0.95, 2.15, gran_val) * von_zeipel;
  var base_photosphere = mix(
    warm_photosphere * solar_lum,
    hot_rgb * hot_lum,
    clamp(wind_style * 0.90 + hot_t * 0.65 + (1.0 - clamp(conv_contrast / 0.45, 0.0, 1.0)) * 0.30, 0.0, 1.0),
  );

  let rsg_trough = vec3f(0.18, 0.008, 0.002);
  let rsg_mid = vec3f(1.08, 0.11, 0.008);
  let rsg_dome = vec3f(2.05, 0.36, 0.030);
  let rsg_col = mix(
    mix(rsg_trough, rsg_mid, smoothstep(0.08, 0.56, gran_val)),
    rsg_dome,
    smoothstep(0.54, 0.96, gran_val),
  ) * gran_relief;
  base_photosphere = mix(base_photosphere, rsg_col, rsg_w);

  let bd_crack = pow(1.0 - gran_val, 1.65) * (0.45 + 0.55 * micro_turb);
  let bd_col = vec3f(0.11, 0.016, 0.012) + vec3f(2.1, 0.24, 0.09) * bd_crack;
  var floor_col = mix(base_photosphere, bd_col, brown_w);

  // --- Stratum 2b: Sunspot Umbra (warm glowing ember + umbral dots) & Radial Penumbra ---
  let base_chromo = chromosphere_palette(temp_k);
  let pen_zone = smoothstep(0.03, 0.18, cav_d) * (1.0 - smoothstep(0.55, 0.80, cav_d)) * (1.0 - spot_supp);
  let umbra_zone = smoothstep(0.52, 0.82, cav_d) * (1.0 - spot_supp);
  let ev_fil = smoothstep(0.18, 0.78, evershed);
  let pen_dark = mix(base_chromo * vec3f(0.46, 0.18, 0.035), star_planck_rgb(temp_k * 0.72) * 0.52, hot_t);
  let pen_bright = star_planck_rgb(temp_k * 0.90) * 2.25;
  let pen_col = mix(pen_dark, pen_bright, ev_fil) * wall_shade;
  floor_col = mix(floor_col, pen_col, pen_zone);

  let umbra_dots = pow(smoothstep(0.58, 0.90, micro_turb), 1.6) * 0.20;
  let umbra_col = mix(vec3f(0.16, 0.024, 0.005) + base_chromo * umbra_dots, star_planck_rgb(temp_k * 0.65) * (0.15 + umbra_dots), hot_t);
  floor_col = mix(floor_col, umbra_col, umbra_zone);

  // --- Stratum 3: Adaptive H-Alpha Chromospheric Fibrils & Faculae ---
  let ph_fib = dual_phase(t_fluid * 0.18);
  let wave_p = fract(t_fluid * 0.22) * 6.2831853;
  let b_perp_sway = cross(rot_n, b_tan);
  let sway = b_perp_sway * (sin(wave_p + star_lut(rot_n * 18.0).r * 6.2831853) * 0.0014);

  let n_mid = normalize(rot_n + v_step * 0.0038 + b_tan * 0.0012 + sway * 0.5);
  let q_mid_a = normalize(n_mid + b_tan * ((ph_fib.x - 0.5) * 0.0065));
  let q_mid_b = normalize(n_mid + b_tan * ((ph_fib.y - 0.5) * 0.0065));
  let surf_mid = mix(
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_mid_a, dpdx_n, dpdy_n),
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_mid_b, dpdx_n, dpdy_n),
    ph_fib.z,
  );

  let n_top = normalize(rot_n + v_step * 0.0080 + b_tan * 0.0024 + sway);
  let q_top_a = normalize(n_top + b_tan * ((ph_fib.x - 0.5) * 0.0090));
  let q_top_b = normalize(n_top + b_tan * ((ph_fib.y - 0.5) * 0.0090));
  let surf_top = mix(
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_top_a, dpdx_n, dpdy_n),
    textureSampleGrad(star_surface_cube, star_cube_sampler, q_top_b, dpdx_n, dpdy_n),
    ph_fib.z,
  );

  // Floating H-alpha dark absorption filaments (+0.0115 R) suppressed cleanly on O/B/A/WD
  let n_fil_top = normalize(rot_n + v_step * 0.0115 + sway * 1.25);
  let fil_top = textureSampleGrad(star_surface_cube, star_cube_sampler, n_fil_top, dpdx_n, dpdy_n).b * (1.0 - spot_supp);
  let fil_shadow = textureSampleGrad(star_surface_cube, star_cube_sampler, n_floor, dpdx_n, dpdy_n).b * (1.0 - spot_supp);

  let fib_mid = surf_mid.r;
  let fib_top = surf_top.r;
  let b_mag = max(surf_mid.a, surf_top.a) * (1.0 - spot_supp * 0.85);
  let chromo_fib = clamp(fib_mid * 0.46 + fib_top * 0.54, 0.0, 1.0);

  // Option A3: blazing quiet photosphere at normal range; reveal delicate H-alpha fibrils in
  // active belts & tight close-ups (suppressed for smooth radiative O/B/A photospheres).
  let close_t = smoothstep(0.014, 0.0022, px_footprint);
  let active_w = smoothstep(0.16, 0.72, b_mag);
  let spot_clear = 1.0 - smoothstep(0.16, 0.55, cav_d);
  let fib_gate = (1.0 - wind_style * 0.85) * (1.0 - brown_w * 0.85);
  let canopy_alpha = clamp(mix(0.08, 0.18, close_t) + active_w * mix(0.10, 0.30, close_t), 0.0, 0.48) * spot_clear * fib_gate;

  let shadow_cast = clamp(1.0 - max(0.0, fib_top - fib_mid) * 0.42, 0.65, 1.0);
  let dark_trough = mix(base_chromo * vec3f(0.82, 0.30, 0.06), base_chromo * 0.65, hot_t);
  let bright_crest = mix(star_planck_rgb(temp_k * 1.06) * 3.8, base_chromo * 3.4, hot_t);
  let canopy_col = mix(dark_trough, bright_crest, chromo_fib) * shadow_cast;
  let stratified = mix(floor_col, canopy_col, canopy_alpha);

  // Active-region plage + bright limb faculae (incandescent lacy network near the solar limb)
  let plage = max(surf_mid.g, surf_top.g * 0.88) * (1.0 - umbra_zone * 0.92) * (1.0 - spot_supp * 0.80);
  let faculae_limb = (1.0 - mu) * smoothstep(0.04, 0.48, mu) * (0.45 + 0.55 * raw_gran);
  let faculae_col = mix(vec3f(6.8, 5.2, 3.0), vec3f(3.8, 4.4, 5.8), hot_t);
  let flare_hot = mix(vec3f(7.5, 4.8, 1.6), vec3f(3.8, 4.6, 6.2), hot_t);

  let limb = star_limb_darkening(mu, temp_k) * pow(max(mu, 0.04), 0.25 * rsg_w);
  let shaded = mix(stratified, stratified * vec3f(0.76, 0.48, 0.32), 0.30 * fil_shadow);
  let fil_tint = mix(vec3f(0.38, 0.055, 0.015), star_planck_rgb(temp_k * 0.62) * 0.34, hot_t);
  let absorbed = mix(shaded, fil_tint, 0.72 * fil_top);
  let lit_core = absorbed
    + flare_hot * (plage * (0.65 + 0.45 * activity.meta1.z))
    + faculae_col * (plage * faculae_limb * 0.85);

  // Vivid H-alpha chromospheric horizon flash ring / RSG soft molecular limb / O-B radiative UV rim
  let one_minus_mu = clamp(1.0 - mu, 0.0, 1.0);
  let limb_flash = pow(one_minus_mu, 6.5) * (0.70 + 0.35 * b_mag + 0.20 * plage) * (1.0 - wind_style * 0.75) * (1.0 - brown_w * 0.8);
  let flash_col = mix(vec3f(1.0, 0.26, 0.045), base_chromo * 1.25, hot_t);
  let rsg_limb_glow = pow(one_minus_mu, 2.0) * limb_soft * vec3f(1.35, 0.26, 0.045) * (1.0 - wind_style);
  let wind_limb_glow = pow(one_minus_mu, 3.4) * wind_style * vec3f(0.62, 0.90, 1.65);
  var hdr_col = lit_core * limb + flash_col * limb_flash * 3.8 + rsg_limb_glow + wind_limb_glow;

  let exotic_mode = i32(round(activity.meta3.w));
  if (exotic_mode == 1) {
    // Magnetized neutron star: cohesive iron crust plates with magnetic fractures + white-hot polar caps + auroral ovals
    let fast_spin = pulsar_spin_angle(spin, t_fluid);
    let p_rot = normalize(star_to_local(hit_unit, fast_spin));
    let m_ax = normalize(PULSAR_MAG_AXIS);
    let mag_abs = abs(dot(p_rot, m_ax));
    let crust_relief = sample_detail(M_COARSE * (p_rot * 4.2)).r;
    let crust_veins = sample_detail(M_FINE * (p_rot * 6.5) + vec3f(0.0, t_fluid * 0.04, 0.0)).b;
    let vein_glow = pow(smoothstep(0.52, 0.92, crust_veins), 2.1);
    let crust_base = mix(vec3f(0.03, 0.08, 0.28), vec3f(0.45, 1.15, 2.55), vein_glow)
      * (0.45 + 0.55 * smoothstep(0.22, 0.82, crust_relief)) * limb;
    let polar_cap = pow(mag_abs, 16.0) * vec3f(4.5, 5.5, 7.0);
    let aurora_ring = exp(-pow((mag_abs - 0.90) / 0.036, 2.0))
      * (0.45 + 0.85 * sample_detail(p_rot * 12.0).b)
      * vec3f(0.85, 1.85, 3.60);
    let mag_sheath = pow(one_minus_mu, 2.8) * vec3f(0.38, 0.95, 2.40);
    hdr_col = crust_base + polar_cap + aurora_ring + mag_sheath;
  } else if (exotic_mode == 2) {
    // Wolf-Rayet high-velocity ionized helium/nitrogen wind ripples + bright radiative core
    let wr_flow = sample_detail(M_COARSE * (rot_n * 5.2) + vec3f(0.0, t_fluid * 0.24, 0.0)).b;
    let wr_rim = pow(one_minus_mu, 1.75) * (0.48 + 0.82 * wr_flow);
    hdr_col = hdr_col * 0.85 + vec3f(0.28, 0.86, 1.78) * wr_rim + vec3f(0.35, 0.78, 1.45) * (0.28 * wr_flow);
  }

  var out: StarSurfaceFragOut;
  out.color = vec4f(max(hdr_col, vec3f(0.0)), fade);
  out.depth = out_depth;
  return out;
}

// ============================================================================
// 2. Raymarched Chromospheric Spicule Horizon Shell (`1.000 R -> 1.036 R`)
// ============================================================================

struct SpiculeOut {
  @builtin(position) position: vec4f,
  @location(0) world_pos: vec3f,
};

@vertex
fn vs_star_spicules(@location(0) local: vec3f) -> SpiculeOut {
  let spicule_r = 1.036;
  let world = scene.star_center.xyz + local * (scene.star_color.w * spicule_r);
  var out: SpiculeOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.world_pos = world;
  return out;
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

@fragment
fn fs_star_spicules(in: SpiculeOut) -> @location(0) vec4f {
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.32, 0.62, scene.lod_meta.x)) * exit_vis;
  if (fade <= 0.01) {
    discard;
  }

  let core_r = max(scene.star_color.w, 1e-6);
  let spin = scene.camera_forward.w;
  let oblateness = clamp(activity.meta3.z, 0.72, 1.0);
  let inv_scale = vec3f(1.0, 1.0 / oblateness, 1.0);
  let ro_s = star_to_local(-scene.star_center.xyz / core_r, spin) * inv_scale;
  let rd_s = star_to_local(normalize(in.world_pos), spin) * inv_scale;

  let outer_r = 1.0 + clamp(activity.meta1.x * 1.35, 0.022, 0.032);
  let outer_hit = intersect_scaled_sphere(ro_s, rd_s, outer_r);
  if (outer_hit.y < 0.0 || outer_hit.x > outer_hit.y) {
    discard;
  }

  let impact = length(cross(ro_s, rd_s)) / max(length(rd_s), 1e-6);
  if (impact < 0.986) {
    discard;
  }

  let inner_hit = intersect_scaled_sphere(ro_s, rd_s, 1.000);
  let t_start = max(0.0, outer_hit.x);
  var t_end = outer_hit.y;
  if (inner_hit.x > 0.0 && inner_hit.x < t_end) {
    t_end = inner_hit.x;
  }
  if (t_end <= t_start) {
    discard;
  }

  let steps = 16;
  let dt = (t_end - t_start) / f32(steps);
  let jitter = ign_jitter(in.position.xy);
  let t_fluid = scene.star_info.y;
  let t_anim = fract(t_fluid * 0.075);
  let temp_k = max(scene.star_info.x, 1200.0);
  let base_chromo = chromosphere_palette(temp_k);
  let wind_style = clamp(activity.meta3.x, 0.0, 1.0);
  let limb_soft = clamp(activity.meta2.w, 0.0, 0.6);
  let prom_mode = i32(round(activity.meta3.y));
  let mode_scale = mix(select(1.0, 0.26, prom_mode == 3), 0.72, wind_style) * (1.0 - limb_soft * 0.45);

  var emit_acc = vec3f(0.0);
  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let p = ro_s + rd_s * t;
    let r = length(p);
    let h_norm = clamp((r - 1.0) / max(outer_r - 1.0, 1e-4), 0.0, 1.0);
    let n_dir = p / max(r, 1e-4);

    let field_s = textureSampleLevel(star_field_cube, star_cube_sampler, n_dir, 0.0);
    let surf_s = textureSampleLevel(star_surface_cube, star_cube_sampler, n_dir, 0.0);
    let b_tan = normalize(field_s.rgb * 2.0 - vec3f(1.0) + vec3f(1e-5));
    let n_tilted = normalize(n_dir + b_tan * (h_norm * 0.024 * (0.35 + surf_s.a)));

    // Crisp individually resolved plasma spicule tufts surging & retracting along the exact limb
    let cell_phase = sample_detail(n_tilted * 14.0).a;
    let surge = 0.70 + 0.34 * sin(fract(t_fluid * 0.26 + cell_phase) * 6.2831853);
    let needle_a = sample_detail(n_tilted * 22.0 - n_dir * (h_norm * 0.28 + t_anim)).b;
    let needle_b = sample_detail(n_tilted * 44.0 + vec3f(0.19, 0.37, 0.53) - n_dir * fract(t_anim * 1.45)).a;
    let needle = pow(smoothstep(0.24, 0.82, needle_a * 0.68 + needle_b * 0.32), 1.35);
    let active_tall = (0.68 + 0.45 * surf_s.a) * surge;
    let height_cutoff = clamp((needle * active_tall - h_norm * 0.82) * 4.2, 0.0, 1.0);
    let base_rim = exp(-h_norm * 9.5);

    let solar_base = mix(vec3f(3.6, 1.85, 0.55), base_chromo * 2.8, smoothstep(4200.0, 5800.0, temp_k) * 0.45);
    let solar_tip = vec3f(1.55, 0.16, 0.025);
    let wind_base = vec3f(1.6, 2.5, 4.2);
    let wind_tip = vec3f(0.55, 1.15, 2.8);
    let base_col = mix(solar_base, wind_base, wind_style);
    let tip_col = mix(solar_tip, wind_tip, wind_style);
    let h_col = mix(base_col, tip_col, smoothstep(0.0, 0.72, h_norm));
    emit_acc = emit_acc + h_col * (height_cutoff * 1.85 + base_rim * 0.82) * dt;
  }

  let out_rgb = emit_acc * 36.0 * fade * mode_scale;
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
  let lerp_dir = normalize(mix(p_a, p_b, u) + sheet_tan * (lat_off + twist * 0.032 * sin(6.283185 * u)));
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
  let prom_mode = i32(round(activity.meta3.y));
  let rain_vis = select(0.16, 1.0, prom_mode == 0);
  let oblateness = clamp(activity.meta3.z, 0.72, 1.0);
  let fade = (1.0 - smoothstep(0.16, 0.42, scene.lod_meta.x)) * exit_vis * smoothstep(0.28, 0.65, flux) * rain_vis;
  if (fade <= 0.01) {
    var hidden: RainOut;
    hidden.position = vec4f(2.0, 2.0, 0.0, 1.0);
    hidden.uv = c;
    hidden.tint_alpha = vec4f(0.0);
    return hidden;
  }

  let tube_seed = f32(reg_idx * 8u + tube_idx);
  let th0 = fract(sin(tube_seed * 19.31 + 0.71) * 43758.5453);
  let th1 = fract(sin(tube_seed * 73.17 + 3.19) * 28461.231);

  let fid = f32(instance_index);
  let h0 = fract(sin(fid * 12.9898 + 1.23) * 43758.5453);
  let h2 = fract(sin(fid * 37.719 + 9.12) * 19372.814);

  let anim_speed = 0.08 + 0.06 * th1 + reg.arch_params.z * 0.06;
  let u_raw = fract(h0 + scene.star_info.y * anim_speed * select(-1.0, 1.0, tube_idx < 4u));
  let u = mix(0.05, 0.95, u_raw);
  let lat_off = (th0 - 0.5) * 0.036 + (h2 - 0.5) * 0.007;
  let h_scale = 0.46 + 0.48 * th1;
  let arch_h = max(0.030, reg.arch_params.x * h_scale);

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
  let oblate_v = vec3f(1.0, oblateness, 1.0);
  let w_pos = scene.star_center.xyz + star_to_world(p_loc * oblate_v, spin) * core_r;
  let w_dir = normalize(star_to_world((p_next - p_loc) * oblate_v, spin) + vec3f(1e-5));
  let view_dir = normalize(-w_pos);
  let side_raw = cross(w_dir, view_dir);
  let side = normalize(select(scene.camera_right.xyz, side_raw, dot(side_raw, side_raw) > 1e-6));

  let streak_len = (0.010 + 0.016 * h0) * core_r;
  let streak_w = (0.0016 + 0.0014 * h2) * core_r;
  let world_v = w_pos + w_dir * (c.x * streak_len) + side * (c.y * streak_w);

  let temp_k = max(scene.star_info.x, 1800.0);
  let hot_t = clamp((temp_k - 6800.0) / 7000.0, 0.0, 1.0);
  let rain_col = mix(
    mix(vec3f(1.9, 0.55, 0.08), vec3f(3.4, 1.95, 0.65), 0.35 + 0.55 * th1),
    chromosphere_palette(temp_k) * 2.2,
    hot_t,
  );
  let arc_vis = pow(sin(3.14159265 * u_raw), 1.85);

  var out: RainOut;
  out.position = scene.view_proj * vec4f(world_v, 1.0);
  out.uv = c;
  out.tint_alpha = vec4f(rain_col * (0.45 + 0.55 * reg.arch_params.w), fade * arc_vis * 0.78);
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
  let streak = exp(-in.uv.x * in.uv.x * 3.4) * exp(-in.uv.y * in.uv.y * 4.5);
  return vec4f(in.tint_alpha.rgb * streak * a, 0.0);
}

// ============================================================================
// 4. Exotic Phenomena (Pulsar Beams, Wolf-Rayet Shell) & Binary Tidal Bridge
// ============================================================================

struct ExoticOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) tint_kind: vec4f,
  @location(2) flow_seed: vec2f,
};

fn hidden_exotic_vert() -> ExoticOut {
  var h: ExoticOut;
  h.position = vec4f(2.0, 2.0, 0.0, 1.0);
  h.uv = vec2f(0.0);
  h.tint_kind = vec4f(0.0);
  h.flow_seed = vec2f(0.0);
  return h;
}

@vertex
fn vs_star_exotic(@builtin(vertex_index) vertex_index: u32) -> ExoticOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let quad_id = vertex_index / 6u;
  let c = corners[vertex_index % 6u];
  let exotic_mode = i32(round(activity.meta3.w));
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.45, 0.72, scene.lod_meta.x)) * exit_vis;
  if (fade <= 0.01 || exotic_mode <= 0) {
    return hidden_exotic_vert();
  }

  let core_r = max(scene.star_color.w, 1e-6);
  let spin = scene.camera_forward.w;
  let t_fluid = scene.star_info.y;

  if (exotic_mode == 1) {
    return hidden_exotic_vert();
  }

  if (exotic_mode == 2) {
    // Wolf-Rayet expanding turbulent ionized wind nebula halo
    if (quad_id > 0u) {
      return hidden_exotic_vert();
    }
    let rad = core_r * 3.6;
    let v_world = scene.star_center.xyz
      + scene.camera_right.xyz * (c.x * rad)
      + scene.camera_up.xyz * (c.y * rad);
    var out: ExoticOut;
    out.position = scene.view_proj * vec4f(v_world, 1.0);
    out.uv = c;
    out.tint_kind = vec4f(0.34, 0.96, 1.88, -fade * 1.15);
    out.flow_seed = vec2f(t_fluid * 0.24, 0.61);
    return out;
  }

  if (exotic_mode == 3) {
    // Close-binary Roche-lobe tidal plasma bridge connecting primary -> companion
    if (quad_id > 0u) {
      return hidden_exotic_vert();
    }
    let delta_world = activity.regions[0].pole_a.xyz;
    let dist = max(length(delta_world), 1e-4);
    let dir = delta_world / dist;
    let comp_r = max(activity.regions[0].pole_a.w, core_r * 0.25);
    let start_pt = scene.star_center.xyz + dir * (core_r * 0.78);
    let end_pt = scene.star_center.xyz + delta_world - dir * (comp_r * 0.78);
    let u_arc = c.y * 0.5 + 0.5;
    let mid_line = mix(start_pt, end_pt, u_arc);
    let bow_raw = cross(dir, normalize(-mid_line));
    let side = normalize(select(scene.camera_up.xyz, bow_raw, dot(bow_raw, bow_raw) > 1e-6));
    let s_arc = sin(3.14159265 * u_arc);
    let bow_pt = mid_line + side * (s_arc * dist * 0.14);
    let pinch_w = mix(0.42, 0.22, s_arc) * min(core_r, comp_r);
    let v_world = bow_pt + side * (c.x * pinch_w);

    var out: ExoticOut;
    out.position = scene.view_proj * vec4f(v_world, 1.0);
    out.uv = vec2f(c.x, u_arc);
    out.tint_kind = vec4f(2.9, 0.48, 0.05, 2.0 + fade);
    out.flow_seed = vec2f(t_fluid * 0.22, 0.29);
    return out;
  }

  return hidden_exotic_vert();
}

@fragment
fn fs_star_exotic(in: ExoticOut) -> @location(0) vec4f {
  let k = in.tint_kind.w;
  if (abs(k) <= 0.005) {
    discard;
  }

  if (k < 0.0) {
    // Spherical shell halo (Pulsar magnetosphere / Wolf-Rayet expanding wind nebula)
    let r = length(in.uv);
    if (r >= 1.0) {
      discard;
    }
    let fade = -k;
    let inner_hole = smoothstep(0.24, 0.36, r);
    let outer_edge = pow(1.0 - smoothstep(0.28, 1.0, r), 1.9);
    let dir_uv = in.uv / max(r, 1e-4);
    let shell_wave = 0.58 + 0.42 * sin(r * 16.0 - fract(in.flow_seed.x) * 6.2831853);
    let wisps = sample_detail(vec3f(dir_uv * 1.45 + vec2f(r * 0.45), r * 1.4 - fract(in.flow_seed.x * 0.4))).b;
    let intensity = inner_hole * outer_edge * (0.28 + 0.95 * wisps * shell_wave) * fade * 0.55;
    return vec4f(in.tint_kind.rgb * intensity, 0.0);
  }

  if (k > 1.5) {
    // Tidal Roche-lobe plasma stream bridging close binary companions
    let fade = k - 2.0;
    let x_win = 1.0 - smoothstep(0.45, 1.0, abs(in.uv.x));
    let perp = exp(-in.uv.x * in.uv.x * 3.8) * x_win;
    let end_fade = pow(smoothstep(0.0, 0.16, in.uv.y) * (1.0 - smoothstep(0.84, 1.0, in.uv.y)), 0.7);
    let stream_a = sample_detail(vec3f(in.uv.y * 4.2 - fract(in.flow_seed.x), in.uv.x * 2.2, 0.37)).b;
    let stream_b = sample_detail(vec3f(in.uv.y * 7.5 - fract(in.flow_seed.x * 1.5), in.uv.x * 3.5, 0.71)).a;
    let knots = smoothstep(0.16, 0.86, stream_a * 0.65 + stream_b * 0.35);
    let hot_col = mix(in.tint_kind.rgb, vec3f(0.95, 2.05, 3.85), smoothstep(0.38, 0.92, in.uv.y));
    let intensity = perp * end_fade * (0.48 + 1.15 * knots) * fade * 1.65;
    return vec4f(hot_col * intensity, 0.0);
  }

  // Fallback minimal glow
  let fade = k;
  let x_win = 1.0 - smoothstep(0.30, 1.0, abs(in.uv.x));
  let spine = exp(-in.uv.x * in.uv.x * 9.5);
  let axial = smoothstep(0.0, 0.08, in.uv.y) * pow(1.0 - smoothstep(0.08, 0.96, in.uv.y), 2.2);
  return vec4f(in.tint_kind.rgb * (spine * x_win * axial * fade * 0.5), 0.0);
}

// ============================================================================
// 5. True 3D Volumetric Relativistic Pulsar (Helical Jets, Dipole Field, Torus)
// ============================================================================

struct PulsarVolOut {
  @builtin(position) position: vec4f,
  @location(0) world_pos: vec3f,
};

@vertex
fn vs_star_pulsar_vol(@location(0) local: vec3f) -> PulsarVolOut {
  let bound_r = 14.0;
  let world = scene.star_center.xyz + local * (scene.star_color.w * bound_r);
  var out: PulsarVolOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.world_pos = world;
  return out;
}

@fragment
fn fs_star_pulsar_vol(in: PulsarVolOut) -> @location(0) vec4f {
  let exotic_mode = i32(round(activity.meta3.w));
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.45, 0.72, scene.lod_meta.x)) * exit_vis;
  if (exotic_mode != 1 || fade <= 0.01) {
    discard;
  }

  let core_r = max(scene.star_color.w, 1e-6);
  let ro_w = -scene.star_center.xyz / core_r;
  let rd_w = normalize(in.world_pos);

  let r_out = 13.4;
  let outer_hit = intersect_scaled_sphere(ro_w, rd_w, r_out);
  if (outer_hit.y < 0.0 || outer_hit.x > outer_hit.y) {
    discard;
  }

  let inner_hit = intersect_scaled_sphere(ro_w, rd_w, 1.000);
  let t_start = max(0.0, outer_hit.x);
  var t_end = outer_hit.y;
  if (inner_hit.x <= inner_hit.y && inner_hit.x > 0.0 && inner_hit.x < t_end) {
    t_end = inner_hit.x;
  }
  if (t_end <= t_start + 1e-4) {
    discard;
  }

  let spin = scene.camera_forward.w;
  let t_fluid = scene.star_info.y;
  let fast_spin = pulsar_spin_angle(spin, t_fluid);
  let ro_d = star_to_local(ro_w, fast_spin);
  let rd_d = normalize(star_to_local(rd_w, fast_spin));

  // Co-rotating orthonormal basis around inclined dipole axis PULSAR_MAG_AXIS
  let m_ax = normalize(PULSAR_MAG_AXIS);
  let up_ref = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(m_ax.x) < 0.85);
  let m_u = normalize(cross(up_ref, m_ax));
  let m_v = cross(m_ax, m_u);

  // Relativistic Doppler beaming factor from line-of-sight alignment of the jet axis
  let jet_world = normalize(star_to_world(m_ax, fast_spin));
  let to_eye_w = normalize(-scene.star_center.xyz);
  let doppler_cos = dot(jet_world, to_eye_w);

  let t_scroll = fract(t_fluid * 0.42);
  let t_ring = fract(t_fluid * 0.28) * 6.2831853;
  let t_wind = fract(t_fluid * 0.12);
  let t_twist = fract(t_fluid * 0.35) * 6.2831853;

  let steps = 88;
  let dt = (t_end - t_start) / f32(steps);
  let jitter = ign_jitter(in.position.xy);

  let eff_core_floor = dt * 0.34;
  let eff_sheath_floor = dt * 0.46;
  let eff_arc_w = max(0.038, dt * 0.36);
  let eff_torus_h = max(0.055, dt * 0.38);

  var accum = vec3f(0.0);
  var opt_depth = 0.0;

  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let p_w = ro_w + rd_w * t;
    let p_d = ro_d + rd_d * t;
    let r2 = dot(p_d, p_d);
    if (r2 < 0.99 || r2 > r_out * r_out) {
      continue;
    }
    let r_len = sqrt(r2);

    var step_emit = vec3f(0.0);
    var step_density = 0.0;

    // 1. Collimated Twin Relativistic Synchrotron Jets along +/- m_ax
    let z_ax = dot(p_d, m_ax);
    let z_abs = abs(z_ax);
    let px = dot(p_d, m_u);
    let pz = dot(p_d, m_v);
    let rho = sqrt(px * px + pz * pz);

    if (z_abs > 0.88 && z_abs < 13.0 && rho < 0.36 + 0.24 * pow(z_abs, 0.85)) {
      let kink_a = z_ax * 0.72 - t_twist;
      let kink_amp = 0.011 * pow(max(z_abs - 1.8, 1e-5), 1.05);
      let px_k = px - cos(kink_a) * kink_amp;
      let pz_k = pz - sin(kink_a) * kink_amp;
      let rho_k = sqrt(px_k * px_k + pz_k * pz_k);

      let r_core = max(0.058 + 0.028 * pow(z_abs, 0.68), eff_core_floor);
      let r_sheath = max(0.18 + 0.12 * pow(z_abs, 0.80), eff_sheath_floor);

      let twist_a = z_ax * 1.45 - t_twist;
      let ct = cos(twist_a);
      let st = sin(twist_a);
      let hx = px_k * ct - pz_k * st;
      let hz = px_k * st + pz_k * ct;

      let filament = sample_detail(vec3f(hx * 1.55, z_abs * 0.34 - t_scroll, hz * 1.55)).b;
      let shock_knot = sample_detail(vec3f(px_k * 0.78, z_abs * 0.44 - t_scroll * 1.45, pz_k * 0.78)).a;
      let knot_pulse = pow(max(smoothstep(0.28, 0.82, filament * 0.60 + shock_knot * 0.40), 1e-5), 1.45);

      let axial_env = smoothstep(0.90, 1.18, z_abs) * pow(max(1.0 - smoothstep(1.4, 12.6, z_abs), 1e-5), 2.1);
      let spine = exp(-(rho_k * rho_k) / (r_core * r_core)) * (0.48 + 0.95 * knot_pulse);
      let sheath = exp(-(rho_k * rho_k) / (r_sheath * r_sheath)) * (0.18 + 0.92 * knot_pulse);

      let pole_sign = select(-1.0, 1.0, z_ax >= 0.0);
      let beam_cos = pole_sign * doppler_cos;
      let doppler_gain = clamp(1.0 + 0.52 * beam_cos, 0.38, 1.58);
      let approach_w = clamp(0.5 + 0.5 * beam_cos, 0.0, 1.0);

      let core_col = mix(vec3f(0.65, 1.15, 2.55), vec3f(2.05, 3.00, 4.10), approach_w);
      let sheath_col = mix(vec3f(0.18, 0.26, 1.35), vec3f(0.36, 1.05, 2.65), approach_w);
      let jet_col = core_col * (spine * 1.65) + sheath_col * (sheath * 0.72);
      let jet_w = axial_env * doppler_gain;
      step_emit = step_emit + jet_col * jet_w;
      step_density = step_density + (spine + sheath) * axial_env * 0.42;
    }

    // 2. Delicate 3D Dipolar Magnetic Flux Threads (r = L * sin^2(theta))
    if (r_len > 1.04 && r_len < 5.4) {
      let sin_th = rho / r_len;
      if (sin_th > 0.16) {
        let l_shell = r_len / (sin_th * sin_th);
        let d_l1 = abs(l_shell - 2.0);
        let d_l2 = abs(l_shell - 3.2);
        let d_l3 = abs(l_shell - 4.6);
        let d_shell = min(d_l1, min(d_l2, d_l3));
        let arc_band = exp(-(d_shell * d_shell) / (eff_arc_w * eff_arc_w * 1.4));
        if (arc_band > 0.04) {
          let phi = atan2(pz, px);
          let flux_ribs = pow(max(0.5 + 0.5 * cos(phi * 12.0 + z_ax * 0.50), 1e-5), 7.5);
          let arc_wisp = sample_detail(p_d * 0.65 + vec3f(0.0, t_wind, 0.0)).b;
          let arc_fade = smoothstep(1.04, 1.38, r_len) * (1.0 - smoothstep(1.9, 5.2, r_len)) * (1.0 - 0.40 * abs(z_ax) / r_len);
          let arc_i = arc_band * (0.06 + 1.15 * flux_ribs * arc_wisp) * arc_fade * 0.26;
          step_emit = step_emit + vec3f(0.28, 0.74, 2.35) * arc_i;
          step_density = step_density + arc_i * 0.08;
        }
      }
    }

    // 3. Equatorial Relativistic Pulsar Wind Torus & Termination Shock Ring (Chandra/Vela style)
    let r_eq = length(p_w.xz);
    let y_eq = p_w.y;
    if (r_eq > 1.45 && r_eq < 9.8 && abs(y_eq) < 1.35) {
      let h_scale = max(0.11 + 0.032 * r_eq, eff_torus_h);
      let sheet = exp(-(y_eq * y_eq) / (h_scale * h_scale));
      let r_ring_env = smoothstep(1.5, 2.25, r_eq) * pow(max(1.0 - smoothstep(2.3, 9.4, r_eq), 1e-5), 2.35);
      let term_shock = exp(-pow((r_eq - 2.35) / 0.24, 2.0)) * 1.45;
      let shock_rings = 0.28 + 0.56 * pow(max(0.5 + 0.5 * sin(r_eq * 5.2 - t_ring), 1e-5), 2.0) + term_shock;
      let wind_dir = p_w / max(length(p_w), 1e-4);
      let eq_phi = atan2(p_w.z, p_w.x);
      let swirl_ribs = 0.72 + 0.38 * sin(eq_phi * 6.0 - r_eq * 1.1 + t_ring);
      let wind_wisp = sample_detail(p_w * 0.45 - wind_dir * t_wind).b;
      let torus_i = sheet * r_ring_env * shock_rings * swirl_ribs * (0.30 + 0.90 * wind_wisp) * 0.58;
      let torus_col = mix(vec3f(0.75, 1.85, 3.40), vec3f(0.24, 0.30, 1.35), smoothstep(2.1, 6.4, r_eq));
      step_emit = step_emit + torus_col * torus_i;
      step_density = step_density + torus_i * 0.10;
    }

    if (step_density > 0.001) {
      let soft_att = exp(-opt_depth * 0.16);
      accum = accum + step_emit * soft_att * dt;
      opt_depth = opt_depth + step_density * dt;
    }
  }

  return vec4f(max(accum * fade, vec3f(0.0)), 0.0);
}
