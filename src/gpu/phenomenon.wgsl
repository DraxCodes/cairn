// Unified procedural 3D phenomenon shader for v2 non-galaxy scenes:
//   0 = nebula (12 morphologies via 3D compute LUT + single-scattering ionized rim lighting)
//   1 = black-hole (Schwarzschild curved-ray geodesic lensing + relativistic Doppler beaming + jets)
//   2 = supernova remnant (tangled 3D LUT shock filaments + pulsar wind core)
//   3 = rogue-star, 4 = megastructure, 5 = rogue-planet.
//
// Expects `noise.wgsl` (`fbm`, `fbm3`, `value_noise3`) to be prepended at compile time and
// `noise3d-lut.wgsl` 128³ 3D volume texture bound at group(1) binding(0..1).

struct PhenomenonParams {
  view_proj: mat4x4f,
  camera_pos_radius: vec4f,
  camera_right_kind: vec4f,
  camera_up_subkind: vec4f,
  params_a: vec4f,
  params_b: vec4f,
  color_a: vec4f,
  color_b: vec4f,
  color_c: vec4f,
  light0_pos_rad: vec4f,
  light0_col_int: vec4f,
  light1_pos_rad: vec4f,
  light1_col_int: vec4f,
  light2_pos_rad: vec4f,
  light2_col_int: vec4f,
  vol_box_gain: vec4f,
  hero0_center_gain: vec4f,
  hero0_half_umin: vec4f,
  hero1_center_gain: vec4f,
  hero1_half_umin: vec4f,
  hero_tile_meta: vec4f,
  hero_dir_light: vec4f,
};

@group(0) @binding(0) var<uniform> phenom: PhenomenonParams;
@group(1) @binding(0) var noise_lut: texture_3d<f32>;
@group(1) @binding(1) var noise_sampler: sampler;
@group(2) @binding(0) var baked_phys_tex: texture_3d<f32>;
@group(2) @binding(1) var baked_tint_tex: texture_3d<f32>;
@group(2) @binding(2) var baked_vol_sampler: sampler;
@group(2) @binding(3) var baked_hero_tex: texture_3d<f32>;
@group(2) @binding(4) var baked_hero_tint_tex: texture_3d<f32>;
@group(2) @binding(5) var baked_occ_tex: texture_3d<f32>;

struct PhenomOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) world_pos: vec3f,
};

@vertex
fn vs_phenomenon(@builtin(vertex_index) vertex_index: u32) -> PhenomOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let kind = i32(round(phenom.camera_right_kind.w));
  let is_vol_gas = kind == 0 || kind == 2;
  let base_bound = select(select(1.75, 2.25, kind == 2), 3.25, kind == 0);
  let has_baked = kind == 0 && phenom.vol_box_gain.w > 0.001;
  let r_bound = select(base_bound, max(base_bound, length(phenom.vol_box_gain.xyz) * 1.78), has_baked);
  let r = phenom.camera_pos_radius.w;
  let right = phenom.camera_right_kind.xyz;
  let up = phenom.camera_up_subkind.xyz;
  let cam_dist_units = length(phenom.camera_pos_radius.xyz) / max(r, 1e-6);

  var uv = corners[vertex_index] * r_bound;
  var world_pos = vec3f(0.0);
  if (cam_dist_units < r_bound * 1.18) {
    // Near/inside any phenomenon volume: project onto a full-viewport front plane so panning never clips square edges.
    let fwd = normalize(cross(up, right));
    uv = corners[vertex_index] * 2.4;
    world_pos = fwd * (0.04 * r) + (right * uv.x + up * uv.y) * (0.04 * r);
  } else {
    let sin_a = min(r_bound / max(cam_dist_units, 1e-4), 0.94);
    let uv_span = (r_bound * 1.06) / sqrt(max(1.0 - sin_a * sin_a, 0.10));
    uv = corners[vertex_index] * uv_span;
    let center_rel = -phenom.camera_pos_radius.xyz;
    world_pos = center_rel + right * (uv.x * r) + up * (uv.y * r);
  }

  var out: PhenomOut;
  out.position = phenom.view_proj * vec4f(world_pos, 1.0);
  out.uv = uv;
  out.world_pos = world_pos;
  return out;
}

fn intersect_sphere(ro: vec3f, rd: vec3f, rad: f32) -> vec2f {
  let b = dot(ro, rd);
  let c = dot(ro, ro) - rad * rad;
  let h = b * b - c;
  if (h < 0.0) {
    return vec2f(1.0, -1.0);
  }
  let s = sqrt(h);
  return vec2f(-b - s, -b + s);
}

fn intersect_box(ro: vec3f, rd: vec3f, half_ext: vec3f) -> vec2f {
  let safe_rd = select(
    rd,
    select(vec3f(1e-6), vec3f(-1e-6), rd < vec3f(0.0)),
    abs(rd) < vec3f(1e-6),
  );
  let inv_rd = 1.0 / safe_rd;
  let t0 = (-half_ext - ro) * inv_rd;
  let t1 = (half_ext - ro) * inv_rd;
  let tmin = max(max(min(t0.x, t1.x), min(t0.y, t1.y)), min(t0.z, t1.z));
  let tmax = min(min(max(t0.x, t1.x), max(t0.y, t1.y)), max(t0.z, t1.z));
  return vec2f(tmin, tmax);
}

fn rotate_tilt_x(p: vec3f, angle: f32) -> vec3f {
  let c = cos(angle);
  let s = sin(angle);
  return vec3f(p.x, p.y * c - p.z * s, p.y * s + p.z * c);
}

fn phenom_hash21(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(12.9898, 78.233))) * 43758.5453);
}

fn ign_jitter(px: vec2f) -> f32 {
  let p = vec2u(max(floor(px), vec2f(0.0)));
  var h = p.x * 1664525u + p.y * 1013904223u + 374761393u;
  h = (h ^ (h >> 15u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  return 0.15 + 0.70 * (f32((h ^ (h >> 16u)) & 0xffffu) / 65536.0);
}

fn ign_jitter_temporal(px: vec2f, frame_mod: f32) -> f32 {
  if (frame_mod <= 0.5) {
    return ign_jitter(px);
  }
  let p = vec2u(max(floor(px), vec2f(0.0)));
  var h = p.x * 1664525u + p.y * 1013904223u + 374761393u;
  h = (h ^ (h >> 15u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  let base = f32((h ^ (h >> 16u)) & 0xffffu) / 65536.0;
  let shifted = fract(base + frame_mod * 0.61803398875);
  return 0.12 + 0.76 * shifted;
}

fn hero_sphere_weight(local_p: vec3f) -> f32 {
  return 1.0 - smoothstep(0.56, 0.95, length(local_p));
}

fn sample_hero_atlas(
  local_p: vec3f,
  u_min: f32,
  u_max: f32,
  half_tex: f32,
  fine_warp: vec3f,
) -> vec4f {
  let local_uvw = vec3f(
    local_p.x * 0.5 + 0.5,
    0.5 - local_p.y * 0.5,
    local_p.z * 0.5 + 0.5,
  ) + fine_warp;
  let clamped = clamp(local_uvw, vec3f(half_tex), vec3f(1.0 - half_tex));
  let atlas_uvw = vec3f(mix(u_min, u_max, clamped.x), clamped.y, clamped.z);
  return textureSampleLevel(baked_hero_tex, baked_vol_sampler, atlas_uvw, 0.0);
}

fn sample_hero_tint_atlas(
  local_p: vec3f,
  u_min: f32,
  u_max: f32,
  half_tex: f32,
  fine_warp: vec3f,
) -> vec4f {
  let local_uvw = vec3f(
    local_p.x * 0.5 + 0.5,
    0.5 - local_p.y * 0.5,
    local_p.z * 0.5 + 0.5,
  ) + fine_warp;
  let clamped = clamp(local_uvw, vec3f(half_tex), vec3f(1.0 - half_tex));
  let atlas_uvw = vec3f(mix(u_min, u_max, clamped.x), clamped.y, clamped.z);
  return textureSampleLevel(baked_hero_tint_tex, baked_vol_sampler, atlas_uvw, 0.0);
}

fn sample_dust_shadow_fast(
  p_s: vec3f,
  inv_box: vec3f,
  mode: i32,
  h_c: vec3f,
  h_h: vec3f,
  h_umin: f32,
  h_umax: f32,
  h_gain: f32,
  half_tex: f32,
) -> f32 {
  if (mode > 0) {
    let hl = (p_s - h_c) / h_h;
    let w = hero_sphere_weight(hl);
    if (w > 0.005) {
      return min(sample_hero_atlas(hl, h_umin, h_umax, half_tex, vec3f(0.0)).r * h_gain, 1.45) * w;
    }
    return 0.0;
  }
  let uvw_b = clamp(p_s * inv_box * 0.5 + vec3f(0.5), vec3f(0.0), vec3f(1.0));
  let uvw = vec3f(uvw_b.x, 1.0 - uvw_b.y, uvw_b.z);
  return textureSampleLevel(baked_phys_tex, baked_vol_sampler, uvw, 0.0).r;
}

fn hdr_soft_knee(lin: vec3f, threshold: f32) -> vec3f {
  let clamped = max(lin, vec3f(0.0));
  let peak = max(clamped.r, max(clamped.g, clamped.b));
  if (peak <= threshold) {
    return clamped;
  }
  let rolled_peak = threshold + 14.0 * ((peak - threshold) / ((peak - threshold) + 14.0));
  return clamped * (rolled_peak / peak);
}

// Map phenomenon radiance into calibrated linear HDR with a high soft ceiling above f16 spike risk
// so Doppler-beamed accretion arcs, photon rings, ionized filaments, and beacons shine under AgX.
fn hdr_phenom(c: vec3f) -> vec3f {
  return hdr_soft_knee(pow(max(c, vec3f(0.0)), vec3f(1.65)), 8.0);
}

// Calibrate nebular color swatches once before radiative transfer integration so faint outer
// gossamer wisps keep authentic dynamic range without mid-integration gamma skew.
fn calibrate_nebula_swatch(c: vec3f) -> vec3f {
  return pow(max(c, vec3f(0.0)), vec3f(1.85));
}

fn hdr_nebula_tonemap(lin: vec3f) -> vec3f {
  return hdr_soft_knee(lin, 9.0);
}

fn sample_lut(p: vec3f, salt: f32) -> vec4f {
  let s_off = vec3f(salt * 0.173, salt * 0.317, salt * 0.491);
  return textureSampleLevel(noise_lut, noise_sampler, p * 0.44 + s_off, 0.0);
}

fn dual_phase_phenom(t: f32) -> vec3f {
  let p0 = fract(t);
  let p1 = fract(t + 0.5);
  let w = abs(2.0 * p0 - 1.0);
  return vec3f(p0, p1, w);
}

struct NebulaSample {
  emit: f32,
  dust: f32,
  fil: f32,
  wall: f32,
  refl: f32,
};

fn schlick_hg(cos_theta: f32) -> f32 {
  let d = max(1.16 - 0.56 * cos_theta, 0.35);
  return clamp(0.62 / (d * d), 0.45, 2.05);
}

fn schlick_hg_dual(cos_theta: f32) -> f32 {
  let df = max(1.30 - 0.88 * cos_theta, 0.24);
  let db = max(1.05 + 0.38 * cos_theta, 0.36);
  let fwd = 0.52 / (df * df);
  let back = 0.34 / (db * db);
  return clamp(mix(back, fwd, 0.68), 0.38, 2.85);
}

fn eagle_cap_factor(pil: f32, py: f32) -> f32 {
  return smoothstep(0.08, 0.30, pil) * smoothstep(0.55, 0.88, py);
}

fn eval_nebula_sample(
  p: vec3f,
  r: f32,
  t: f32,
  subkind: i32,
  cavity: f32,
  gas_density: f32,
  dust_density: f32,
  noise_scale: f32,
  warp_strength: f32,
  time: f32,
  salt: f32,
  radius_ly: f32,
) -> NebulaSample {
  // Deterministic per-nebula yaw + subtle pitch tilt + panoramic triaxial stretch so wide complexes
  // sweep across space as asymmetric curtains and ridges rather than spherical blobs.
  let yaw = select(salt * 1.37, 0.14, subkind == 7);
  let cy = cos(yaw);
  let sy = sin(yaw);
  let p_yaw = vec3f(p.x * cy - p.z * sy, p.y, p.x * sy + p.z * cy);
  let pitch_t = select((fract(salt * 0.41) - 0.5) * 0.42, 0.0, subkind == 1 || subkind == 7 || subkind == 8);
  let p_rot = rotate_tilt_x(p_yaw, pitch_t);
  let aniso_x = select(0.74 + 0.22 * fract(salt * 0.29), 0.64, subkind == 7 || subkind == 8);
  let p_aniso = vec3f(
    p_rot.x * aniso_x,
    p_rot.y * (1.16 + 0.36 * fract(salt * 0.53)),
    p_rot.z * (0.88 + 0.28 * fract(salt * 0.71)),
  );

  // Per-sample distance-driven 4-octave fractal cascade: never turns off inside the nebula!
  let scale_rich = smoothstep(0.5, 18.0, radius_ly);
  let w_oct1 = smoothstep(8.5, 2.2, t);
  let w_oct2 = smoothstep(2.8, 0.48, t) * mix(0.55, 1.0, scale_rich);
  let w_oct3 = smoothstep(0.80, 0.10, t) * mix(0.25, 1.0, scale_rich);

  let ph_neb = dual_phase_phenom(time * 0.018);
  let warp_a = sample_lut(p_rot * 0.44 + vec3f(ph_neb.x * 0.18, 0.0, -ph_neb.x * 0.14), salt);
  let warp_b = sample_lut(p_rot * 0.44 + vec3f(ph_neb.y * 0.18, 0.0, -ph_neb.y * 0.14), salt + 0.37);
  let warp_t = mix(warp_a, warp_b, ph_neb.z);
  let warp = (warp_t.rgb - vec3f(0.5)) * (warp_strength * 0.92);
  let q = p_rot * (noise_scale * 0.24) + warp;

  // Octave 0 (1x macro) + Octave 1 (2.4x meso)
  let oct0 = sample_lut(q, salt + 11.7);
  var oct1 = oct0;
  if (w_oct1 > 0.02) {
    let shimmer = sin(fract(time * 0.05) * 6.2831853) * 0.04;
    oct1 = sample_lut(q * 2.40 + vec3f(0.31 + shimmer, 0.17 - shimmer, 0.49), salt + 29.3);
  }

  // Packed LUT channels: r=cloud_fbm, g=worley_billow, b=ridged_fil, a=detail_turb
  let cloud0 = mix(oct0.r, oct1.a, 0.42 * w_oct1);
  let billow0 = mix(oct0.g, oct1.g, 0.42 * w_oct1);
  let fil0 = mix(oct0.b, oct1.b, 0.46 * w_oct1);
  // High-contrast erosion mask carves genuine dark space between clouds & filaments
  let wisp_erode0 = pow(smoothstep(0.42, 0.86, cloud0 * 0.50 + fil0 * 0.50), 1.35);
  let r_eroded = length(p_aniso) + (warp_t.r - 0.5) * 0.88 + (oct0.b - 0.5) * 0.52 + (oct0.r - 0.5) * 0.34;
  let sphere_guard = smoothstep(3.08, 1.85, r);

  var emit = 0.0;
  var dust = 0.0;
  var wall = smoothstep(0.42, 0.82, billow0);
  var refl = 0.0;
  var fil_out = fil0;

  if (subkind == 1) {
    // Eagle-style Pillars of Creation: 3D C-shaped curved ionization cavern behind & flanking 3 dark sculpted columns
    let p_cav = vec3f(p_rot.x * 0.72, p_rot.y - 0.12, p_rot.z + 0.32 + (warp_t.z - 0.5) * 0.18);
    let r_cav_shell = length(p_cav);
    let open_front = 1.0 - smoothstep(0.58, 0.12, length(vec2f(p_rot.x * 1.15, p_rot.y - 0.16))) * smoothstep(-0.22, 0.24, p_rot.z);
    let cav_wall = exp(-pow((r_cav_shell - 0.74) / 0.36, 2.0)) * open_front * smoothstep(2.15, 0.48, r_eroded);
    let cav_haze = exp(-dot(p_cav, p_cav) * 1.25) * smoothstep(0.28, 0.78, cloud0 * 0.52 + fil0 * 0.48);
    let amphitheater = max(cav_wall * 0.92, cav_haze * 0.56) * smoothstep(-0.34, 0.62, p_rot.y);
    let base_cloud = smoothstep(0.06, -0.58, p_rot.y) * smoothstep(1.85, 0.36, r_eroded) * smoothstep(0.32, 0.80, billow0);
    let tip_warp = vec2f(oct0.r - 0.5, oct1.a - 0.5) * 0.10 + (warp_t.xz - vec2f(0.5)) * 0.075;

    let py0 = clamp((p_rot.y + 0.48) / 1.04, 0.0, 1.0);
    let dp0 = p_rot.xz + tip_warp - vec2f(-0.32 + py0 * 0.09, 0.14 - py0 * 0.04);
    let d0 = length(vec2f(dp0.x, dp0.y * 0.78));
    let pil0 = smoothstep(0.175 - py0 * 0.066, 0.036, d0) * smoothstep(-0.56, -0.28, p_rot.y) * smoothstep(0.58, 0.30, p_rot.y);

    let py1 = clamp((p_rot.y + 0.48) / 0.88, 0.0, 1.0);
    let dp1 = p_rot.xz + tip_warp - vec2f(0.04 + py1 * 0.06, 0.06 + py1 * 0.03);
    let d1 = length(vec2f(dp1.x, dp1.y * 0.78));
    let pil1 = smoothstep(0.155 - py1 * 0.056, 0.032, d1) * smoothstep(-0.56, -0.28, p_rot.y) * smoothstep(0.44, 0.18, p_rot.y);

    let py2 = clamp((p_rot.y + 0.48) / 0.74, 0.0, 1.0);
    let dp2 = p_rot.xz + tip_warp - vec2f(0.34 - py2 * 0.04, 0.16 - py2 * 0.03);
    let d2 = length(vec2f(dp2.x, dp2.y * 0.78));
    let pil2 = smoothstep(0.140 - py2 * 0.048, 0.028, d2) * smoothstep(-0.56, -0.28, p_rot.y) * smoothstep(0.30, 0.08, p_rot.y);

    let pillars = max(pil0, max(pil1, pil2));
    let sculpt = pillars * mix(0.84, 1.0, smoothstep(0.16, 0.72, billow0));
    let skin_mask = 1.0 - smoothstep(0.42, 0.85, sculpt);
    let cap_rim = (eagle_cap_factor(pil0, py0) + eagle_cap_factor(pil1, py1) + eagle_cap_factor(pil2, py2)) * skin_mask * (0.65 + 0.65 * fil0);
    let pillar_rim = smoothstep(0.04, 0.34, sculpt) * skin_mask * (0.65 + 0.65 * fil0);
    let front_cav_clear = 1.0 - smoothstep(-0.20, 0.25, p_rot.z) * 0.55;
    let bg_curtain = amphitheater * front_cav_clear * (0.80 + 0.90 * fil0);
    let front_clear = 1.0 - smoothstep(0.05, 0.26, sculpt);
    emit = (bg_curtain * front_clear * 1.18 + (pillar_rim + cap_rim * 0.88) * 1.48 + base_cloud * 0.26) * gas_density;
    dust = (sculpt * 5.80 + base_cloud * 1.65 + cav_wall * 0.48 * oct0.g) * dust_density;
    wall = max(wall, smoothstep(0.16, 0.66, sculpt));
  } else if (subkind == 2 || subkind == 10) {
    // Planetary / Cat's Eye: crisp hollow translucent ionized double shells + braided radial knots
    let r_shell = length(p_aniso) + (warp_t.r - 0.5) * 0.28 + (oct0.b - 0.5) * 0.18;
    let shell_r = clamp(cavity + 0.44, 0.44, 0.84);
    let inner_void = smoothstep(shell_r * 0.50, shell_r * 0.80, r_shell);
    let shell = exp(-pow((r_shell - shell_r) / 0.09, 2.0));
    let p_cat = vec3f(p_aniso.x * 0.86 + p_aniso.y * 0.48, p_aniso.y * 0.86 - p_aniso.x * 0.48, p_aniso.z * 1.15);
    let r_cat = length(p_cat) + (warp_t.g - 0.5) * 0.22;
    let inner = exp(-pow((r_cat - shell_r * 0.66) / 0.075, 2.0)) * select(0.28, 0.86, subkind == 10);
    let outer_ring = exp(-pow((r_shell - shell_r * 1.48) / 0.16, 2.0)) * 0.34 * smoothstep(0.36, 0.86, fil0);
    let knots = pow(smoothstep(0.36, 0.86, fil0 * 0.64 + cloud0 * 0.36), 1.35) * 1.65;
    emit = ((shell + inner) * inner_void + outer_ring) * knots * gas_density * 1.50;
    dust = shell * smoothstep(0.50, 0.86, cloud0) * dust_density * 0.48;
  } else if (subkind == 3) {
    // Bipolar Butterfly / Hourglass: pinched 3D equatorial dust waist + twin hollow striated membrane wings
    let rho = length(p_rot.xz);
    let waist_r = 0.15 + abs(p_rot.y) * 0.68;
    let tube_t = rho / waist_r;
    let membrane = exp(-pow((tube_t - 0.64) / 0.20, 2.0)) * smoothstep(0.26, 0.50, tube_t) * smoothstep(0.04, 0.24, abs(p_rot.y));
    let lobe_mask = membrane * smoothstep(1.95, 0.44, r_eroded);
    let striation = pow(smoothstep(0.34, 0.86, fil0 * 0.72 + (1.0 - abs(2.0 * oct0.b - 1.0)) * 0.28), 1.40) * 1.72;
    let eq_torus = exp(-pow(p_rot.y / 0.13, 2.0)) * exp(-pow((rho - 0.34) / 0.16, 2.0)) * (0.65 + 0.35 * billow0);
    emit = lobe_mask * striation * gas_density * 1.62;
    dust = (eq_torus * 1.95 + lobe_mask * 0.34 * oct1.a) * dust_density;
  } else if (subkind == 4 || subkind == 6) {
    // Filament (hollow lacy Veil shock shell) & Crab (tangled braided synchrotron cage + pulsar torus)
    let outer_edge = smoothstep(2.05, 0.48, r_eroded);
    let shell_hollow = smoothstep(cavity + 0.30, cavity + 0.64, r_eroded);
    let veil_band = exp(-pow((r_eroded - (cavity + 0.76)) / 0.34, 2.0)) * outer_edge;
    let ridge_thread = smoothstep(0.62, 0.96, 1.0 - abs(2.0 * fil0 - 1.0));
    let sheet_thread = smoothstep(0.62, 0.96, 1.0 - abs(2.0 * oct0.r - 1.0));
    let cage_lace = pow(ridge_thread, 2.2) * 2.15 + pow(sheet_thread, 2.5) * 1.45;
    let shock_sheets = veil_band * cage_lace;
    let p_torus = length(vec2f(length(p_rot.xz) - 0.26, p_rot.y * 1.65));
    let crab_core = select(
      0.0,
      exp(-p_torus * p_torus * 18.0) * (0.42 + 0.85 * ridge_thread) + exp(-r_eroded * 2.1) * cage_lace * 0.55 * smoothstep(0.16, 0.38, r_eroded),
      subkind == 6,
    );
    let rim_mask = select(shell_hollow, smoothstep(0.14, 0.36, r_eroded), subkind == 6);
    emit = (shock_sheets * rim_mask + crab_core) * gas_density * 1.32;
    dust = veil_band * smoothstep(0.58, 0.90, oct1.a) * dust_density * 0.45;
  } else if (subkind == 7 || subkind == 8) {
    // Horsehead / Hand of God: prominent 3D carved dark headland at (0,0,0) framed by wispy ionized arcs & sky bays
    let outer = smoothstep(2.25, 0.38, r_eroded) * smoothstep(0.32, 0.84, cloud0 * 0.50 + fil0 * 0.50);
    let wall_y = -0.10
      + 0.08 * sin(p_rot.x * 1.50)
      - 0.05 * p_rot.z * p_rot.z
      + (warp_t.r - 0.5) * 0.15
      + (oct0.g - 0.5) * 0.08;

    let z_w = p_rot.z + (warp_t.z - 0.5) * 0.15;
    let p_bowl = p_rot - vec3f(0.0, wall_y + 0.28, -0.46);
    let bowl_shell = exp(-pow((length(vec3f(p_bowl.x * 0.72, p_bowl.y * 0.92, p_bowl.z * 0.86)) - 0.68) / 0.34, 2.0));
    let front_bay = 1.0 - smoothstep(0.56, 0.14, length(p_rot.xy - vec2f(-0.08, wall_y + 0.36))) * smoothstep(-0.22, 0.24, z_w);
    let sky_window = smoothstep(0.38, 0.82, fil0 * 0.58 + billow0 * 0.42);
    let above_cliff = smoothstep(wall_y - 0.06, wall_y + 0.16, p_rot.y);
    let ridge_line = exp(-pow((p_rot.y - (wall_y + 0.04)) / 0.085, 2.0)) * exp(-pow((z_w + 0.24) / 0.46, 2.0));
    let stream_str = pow(smoothstep(0.34, 0.88, fil0 * 0.64 + cloud0 * 0.36), 1.45);
    let curtain_3d = smoothstep(0.24, -0.24, z_w - 0.34 * abs(p_rot.x)) * exp(-pow((z_w + 0.36) / 0.46, 2.0));
    let upper_curtain = outer * above_cliff * max(bowl_shell * 0.95, curtain_3d * 1.05) * front_bay * sky_window * (0.35 + 0.90 * stream_str);
    let ridge_glow = outer * ridge_line * (0.95 + 0.95 * fil0);

    // Asymmetric 3D molecular continent beneath wall_y wrapping around the prominent headland
    let below_cliff = smoothstep(wall_y + 0.04, wall_y - 0.18, p_rot.y);
    let cont_z = exp(-pow((p_rot.z - 0.08 * sin(p_rot.x * 1.4)) / 0.42, 2.0));
    let shelf = outer * below_cliff * cont_z * pow(smoothstep(0.26, 0.78, billow0 * 0.60 + cloud0 * 0.40), 1.25);

    // Prominent protruding B33/Hand-of-God headland (~0.30 tall) centered at `(0, wall_y + 0.02, 0)`
    let p_head = (p_rot - vec3f(0.0, wall_y + 0.02, 0.0)) * 0.72;
    let p_gnarl = p_head
      + (warp_t.rgb - vec3f(0.5)) * 0.028
      + (oct1.rgb - vec3f(0.5)) * (0.014 * w_oct1);
    let hy = clamp((p_gnarl.y + 0.04) / 0.20, 0.0, 1.0);
    let neck_bend = vec2f(0.016 * sin(hy * 2.8) + 0.018 * hy, 0.005 * hy);
    let neck_d = p_gnarl.xz - neck_bend;
    let neck_r = length(vec2f(neck_d.x, neck_d.y * 0.68));
    let neck = smoothstep(0.076 - hy * 0.018, 0.020, neck_r)
      * smoothstep(-0.055, 0.01, p_gnarl.y)
      * smoothstep(0.19, 0.115, p_gnarl.y);
    let crest = length((p_gnarl - vec3f(-0.022, 0.132, 0.002)) * vec3f(0.84, 1.32, 0.72));
    let snout = smoothstep(0.072, 0.018, crest);
    let bud_a = smoothstep(0.070, 0.018, length((p_rot - vec3f(-0.46, wall_y - 0.02, -0.04)) * vec3f(0.95, 1.32, 0.76)));
    let bud_b = smoothstep(0.068, 0.018, length((p_rot - vec3f(0.48, wall_y - 0.03, 0.04)) * vec3f(1.0, 1.32, 0.76)));
    let raw_head = max(max(neck, snout * 0.98), max(bud_a, bud_b) * 0.65);
    let skin_noise = mix(0.68, 1.0, smoothstep(0.18, 0.70, billow0 * 0.58 + fil0 * 0.42));
    let headland = raw_head * mix(skin_noise, 1.0, smoothstep(0.18, 0.42, raw_head));
    let head_rim = smoothstep(0.05, 0.34, headland) * (1.0 - smoothstep(0.40, 0.82, headland)) * (0.82 + 0.78 * fil0);

    let p_refl = p_rot - vec3f(-0.36, wall_y - 0.16, 0.06);
    let refl_r = length(p_refl * vec3f(0.92, 1.22, 1.0));
    let refl_wisp = pow(smoothstep(0.36, 0.84, fil0 * 0.60 + billow0 * 0.40), 1.45);
    let refl_pocket = exp(-refl_r * refl_r * 16.0) * refl_wisp;
    refl = clamp(refl_pocket * 1.65, 0.0, 1.0);

    let silhouette_mask = 1.0 - smoothstep(0.12, 0.42, headland);
    emit = ((upper_curtain * 1.02 + ridge_glow * 1.12) * silhouette_mask + head_rim * 1.22 + refl_pocket * 1.35) * gas_density * 1.22;
    dust = (headland * 5.40 + shelf * 2.15 + upper_curtain * 0.10 * oct0.r) * dust_density;
    wall = max(wall, smoothstep(0.14, 0.64, max(headland, ridge_line * outer)));
  } else if (subkind == 9) {
    // Rosette: genuine hollow-centered 3D wreath encircled by scalloped rose petals & dark inward trunks
    let hole = smoothstep(cavity + 0.10, cavity + 0.48, r_eroded);
    let wreath = exp(-pow((r_eroded - (cavity + 0.64)) / 0.42, 2.0)) * hole;
    let petal_wave = 0.70 + 0.30 * sin(atan2(p_rot.y, p_rot.x) * 5.0 + p_rot.z * 2.2) * cos(atan2(p_rot.z, p_rot.x) * 3.0);
    let petals = pow(smoothstep(0.34, 0.84, billow0 * 0.56 + fil0 * 0.44), 1.30) * petal_wave;
    let trunk_lace = pow(smoothstep(0.50, 0.88, oct0.r * 0.55 + oct1.g * 0.45), 1.45);
    emit = wreath * petals * gas_density * 1.72;
    dust = wreath * trunk_lace * smoothstep(cavity + 0.18, cavity + 0.65, r_eroded) * dust_density * 1.55;
  } else if (subkind == 5 || subkind == 11) {
    // Reflection (Pleiades) & Witch Head: swept anisotropic 3D laminar cirrus veils (NO sine stripes!)
    let outer = smoothstep(2.05, 0.30, r_eroded) * wisp_erode0;
    let q_sheet = vec3f(p_rot.x * 0.55 + warp_t.r * 0.45, p_rot.y * 1.38 + warp_t.g * 0.45, p_rot.z * 0.72 + warp_t.b * 0.45);
    let sheet_s = sample_lut(q_sheet * (noise_scale * 0.34), salt + 19.1);
    let cirrus = pow(1.0 - abs(2.0 * sheet_s.r - 1.0), 1.95) * (0.45 + 0.75 * pow(smoothstep(0.34, 0.84, fil0 * 0.55 + cloud0 * 0.45), 1.25));
    emit = outer * cirrus * gas_density * 1.48;
    dust = outer * smoothstep(0.52, 0.88, oct1.r) * (0.45 + 0.55 * cirrus) * dust_density * 0.78;
    refl = clamp(outer * cirrus * 0.90, 0.0, 1.0);
  } else if (subkind == 12) {
    // Dedicated Bok globule: jagged sculpted cometary dark molecular pillar-knot with sharp backlit ionization rim
    let p_tail = vec3f(p_aniso.x * 1.20, p_aniso.y * 0.74, p_aniso.z * 1.20);
    let r_glob = length(p_tail) + (warp_t.r - 0.5) * 0.58 + (oct0.b - 0.5) * 0.42 + (oct1.a - 0.5) * 0.24 * w_oct1;
    let core = smoothstep(0.92, 0.26, r_glob) * smoothstep(0.24, 0.78, billow0 * 0.55 + fil0 * 0.45);
    let skin = smoothstep(0.06, 0.32, core) * (1.0 - smoothstep(0.42, 0.84, core)) * (0.85 + 0.95 * fil0);
    emit = skin * gas_density * 1.45;
    dust = core * dust_density * 3.25;
    wall = max(wall, core);
  } else if (subkind == 13) {
    // Dedicated Herbig-Haro outflow: rocky dusty protostellar torus + crisp collimated knotted plasma jet & parabolic bow shocks
    let j_len = abs(p_rot.y);
    let j_rho = length(p_rot.xz + (warp_t.xz - vec2f(0.5)) * 0.075);
    let jet_w = 0.028 + j_len * 0.068;
    let knots = 0.45 + 0.85 * pow(0.5 + 0.5 * sin(j_len * 18.0 + (oct0.b - 0.5) * 2.5), 2.2);
    let jet = exp(-(j_rho * j_rho) / (jet_w * jet_w)) * smoothstep(0.06, 0.20, j_len) * smoothstep(1.42, 0.65, j_len) * knots;
    let bow1_d = abs(j_len - 0.88 - j_rho * j_rho * 1.65);
    let bow2_d = abs(j_len - 1.24 - j_rho * j_rho * 1.35);
    let bow = (exp(-(bow1_d * bow1_d) / 0.0045) + exp(-(bow2_d * bow2_d) / 0.005) * 0.72) * smoothstep(0.58, 0.08, j_rho);
    let proto_disc = exp(-pow(p_rot.y / 0.09, 2.0)) * smoothstep(0.48, 0.14, r_eroded);
    let shock_str = 0.45 + 1.15 * pow(smoothstep(0.32, 0.88, fil0), 1.5);
    emit = (jet * 1.18 + bow * 2.45) * shock_str * gas_density;
    dust = (proto_disc * 3.10 + smoothstep(0.28, 0.08, r_eroded) * 1.65) * dust_density;
  } else {
    // 0 = Diffuse (Orion M42, Carina, Lagoon, Procedural): asymmetric multi-lobe cliffs + bright ionization arcs + dark rifts
    let p_la = (p_aniso - vec3f(0.42, 0.24, -0.22)) * vec3f(0.76, 1.48, 0.98);
    let p_lb = (p_aniso + vec3f(0.46, -0.30, 0.24)) * vec3f(1.18, 0.80, 1.22);
    let p_lc = (p_aniso - vec3f(-0.18, 0.44, 0.34)) * vec3f(1.30, 0.92, 1.15);
    let r_diff = min(min(length(p_la), length(p_lb)), length(p_lc))
      + (warp_t.r - 0.5) * 1.12
      + (oct0.b - 0.5) * 0.70
      + (oct0.r - 0.5) * 0.44;
    let bay_cut = smoothstep(0.30, 0.78, oct0.g * 0.55 + warp_t.g * 0.45);
    let radial = smoothstep(2.08, 0.26, r_diff) * smoothstep(cavity * 0.40, cavity + 0.28, r_eroded) * mix(0.45, 1.15, bay_cut);
    let carved = pow(smoothstep(0.40, 0.86, billow0 * 0.52 + cloud0 * 0.48), 1.35) * wisp_erode0;
    let shock_ridge = pow(smoothstep(0.42, 0.90, fil0), 1.65) * 1.20;
    let dark_canyon = pow(smoothstep(0.46, 0.84, cloud0 * 0.44 + oct1.a * 0.56), 1.45);
    emit = (carved * 0.94 + shock_ridge) * radial * (1.0 - 0.52 * dark_canyon) * gas_density * 1.34;
    dust = dark_canyon * radial * dust_density * 2.15;
  }

  // Sweeping outer ISM skirt (r in [0.95, 2.95]): feathered interstellar tendrils & dust lanes trailing into deep space
  let ism_band = smoothstep(0.78, 1.28, r) * smoothstep(2.98, 1.75, r);
  if (ism_band > 0.005) {
    let ism_r = r_eroded;
    let ism_cut = smoothstep(2.92, 1.20, ism_r);
    let ism_tendril = pow(smoothstep(0.42, 0.88, fil0 * 0.58 + cloud0 * 0.42), 1.75) * smoothstep(0.28, 0.76, oct0.g);
    let ism_scale = select(1.0, 0.30, subkind == 2 || subkind == 4 || subkind == 6 || subkind == 10);
    let ism_emit = ism_band * ism_cut * ism_tendril * gas_density * 0.34 * ism_scale;
    let ism_dust = ism_band * ism_cut * pow(smoothstep(0.50, 0.88, cloud0 * 0.6 + oct0.b * 0.4), 1.8) * dust_density * 0.22 * ism_scale;
    emit = max(emit, ism_emit);
    dust = max(dust, ism_dust);
  }

  // Empty-space skipping: subtractive Nubis-style fractal erosion inside non-empty volumes so
  // close-ups carve razor-crisp backlit dust folds & wispy tendrils against deep black voids.
  if ((emit > 0.008 || dust > 0.008) && (w_oct2 > 0.02 || w_oct3 > 0.02)) {
    var micro_crag = 0.5;
    var micro_fil = fil0;
    var oct2 = oct1;
    if (w_oct2 > 0.02) {
      oct2 = sample_lut(
        q * 6.20 + (oct1.rgb - vec3f(0.5)) * 0.35 + vec3f(0.61, 0.23, 0.11),
        salt + 47.9,
      );
      micro_crag = mix(0.5, oct2.g * 0.55 + oct2.a * 0.45, w_oct2);
      micro_fil = mix(micro_fil, oct2.b * 0.65 + oct2.a * 0.35, 0.52 * w_oct2);
    }
    if (w_oct3 > 0.02) {
      let oct3 = sample_lut(
        q * 15.50 + (oct2.rgb - vec3f(0.5)) * 0.28 + vec3f(0.13, 0.71, 0.39),
        salt + 83.1,
      );
      let fold3 = 1.0 - abs(2.0 * oct3.r - 1.0);
      micro_crag = mix(micro_crag, oct3.g * 0.50 + oct3.a * 0.50, 0.58 * w_oct3);
      micro_fil = mix(micro_fil, fold3 * 0.55 + oct3.b * 0.45, 0.58 * w_oct3);
    }
    let erode_noise = clamp(micro_crag * 0.62 + micro_fil * 0.38, 0.0, 1.0);
    let erode_k = 0.50 * max(w_oct2, w_oct3);
    let emit_erode = clamp(
      (emit - erode_k * (1.0 - erode_noise) * gas_density * 0.95) / max(1.0 - erode_k * 0.65, 0.35),
      0.0,
      4.0,
    );
    // Preserve solid dark cores for tall dust pillars, Horsehead headlands, and Bok globules
    let core_protect = select(0.0, smoothstep(0.65, 2.20, dust), subkind == 1 || subkind == 7 || subkind == 8 || subkind == 12);
    let dust_erode_k = erode_k * (1.0 - 0.85 * core_protect);
    let dust_erode = clamp(
      (dust - dust_erode_k * (1.0 - micro_crag) * dust_density * 1.15) / max(1.0 - dust_erode_k * 0.70, 0.30),
      0.0,
      6.0,
    );
    let edge_band = smoothstep(0.02, 0.32, emit_erode + dust_erode) * (1.0 - smoothstep(0.42, 1.05, dust_erode));
    let ridge_tendril = pow(micro_fil, 2.2) * max(w_oct2, w_oct3) * 0.58 * edge_band * gas_density;
    emit = emit_erode + ridge_tendril;
    dust = dust_erode;
    fil_out = micro_fil;
    wall = mix(wall, smoothstep(0.32, 0.80, micro_crag), 0.50 * max(w_oct2, w_oct3));
  }

  return NebulaSample(emit * sphere_guard, dust * sphere_guard, fil_out, wall, refl);
}

fn eval_light_pocket_star(
  b: f32,
  col: vec3f,
  intensity: f32,
  cam_dist: f32,
  star_vis: f32,
) -> vec3f {
  let core_r = clamp(0.0028 * max(cam_dist, 0.20), 0.0012, 0.0075);
  let halo_r = clamp(core_r * 4.5, 0.006, 0.028);
  let core = exp(-(b * b) / (core_r * core_r)) * 1.45;
  let mie = exp(-(b * b) / (halo_r * halo_r)) * 0.16;
  let core_col = mix(col, vec3f(1.0, 0.98, 0.96), 0.55);
  return (core_col * core + col * mie) * intensity * star_vis;
}

fn eval_light_pocket_star_glare(
  b: f32,
  perp_xy: vec2f,
  col: vec3f,
  intensity: f32,
  cam_dist: f32,
  star_vis: f32,
) -> vec3f {
  let edge_fade = smoothstep(0.16, 0.055, b);
  if (edge_fade <= 0.001) {
    return vec3f(0.0);
  }
  let core_r = clamp(0.0026 * max(cam_dist, 0.20), 0.0011, 0.0065);
  let halo_r = clamp(core_r * 4.0, 0.006, 0.024);
  let bloom_r = clamp(core_r * 9.5, 0.015, 0.050);
  let core = exp(-(b * b) / (core_r * core_r)) * 1.85;
  let mie = exp(-(b * b) / (halo_r * halo_r)) * 0.22 + exp(-(b * b) / (bloom_r * bloom_r)) * 0.048;
  var spike = 0.0;
  if (intensity > 1.44) {
    let sx = abs(perp_xy.x);
    let sy = abs(perp_xy.y);
    let spike_len = bloom_r * 1.15;
    let spike_w = core_r * 0.45;
    spike = (exp(-sx / spike_w) * exp(-sy / spike_len) + exp(-sy / spike_w) * exp(-sx / spike_len)) * 0.24;
  }
  let core_col = mix(col, vec3f(1.0, 0.98, 0.96), 0.62);
  return (core_col * core + col * (mie + spike)) * intensity * star_vis * edge_fade;
}

fn eval_light_pocket_scatter(
  p: vec3f,
  rd: vec3f,
  l_pos: vec3f,
  l_rad: f32,
  l_col: vec3f,
  l_int: f32,
  dust: f32,
  emit: f32,
  fil: f32,
  powder: f32,
) -> vec3f {
  let lv = l_pos - p;
  let d2 = dot(lv, lv);
  let r2 = max(l_rad * l_rad * 0.36, 0.014);
  let atten = l_int / ((1.0 + d2 / r2) * (1.0 + d2 * 0.45));
  if (atten <= 0.025) {
    return vec3f(0.0);
  }
  let inv_d = inverseSqrt(max(d2, 1e-6));
  let cos_l = dot(rd, -lv) * inv_d;
  let hg_l = schlick_hg(cos_l);
  let rim_l = mix(0.65, 1.35, fil) * powder;
  let scatter_w = (0.34 * emit + 0.78 * min(dust, 1.2)) * rim_l * hg_l;
  return l_col * (atten * scatter_w);
}

// Lightweight procedural outer interstellar medium (ISM) skirt so monumental nebulae trail
// gossamer dust rivers and faint ionized wisps into deep space instead of terminating at a box edge.
fn eval_outer_ism_skirt(
  p_l: vec3f,
  inv_box: vec3f,
  salt: f32,
  col_gas: vec3f,
  col_dust: vec3f,
  vol_gain: f32,
) -> vec4f {
  let q_box = p_l * inv_box;
  let r_e = length(q_box);
  if (r_e < 0.72 || r_e > 1.70) {
    return vec4f(0.0);
  }
  let skirt_env = smoothstep(0.72, 1.02, r_e) * smoothstep(1.70, 0.96, r_e);
  // Single-sample multi-channel skirt evaluation halves outer-ISM texture bandwidth on 1440p.
  let l0 = sample_lut(p_l * 0.44 + vec3f(0.17, -0.11, 0.29), salt + 7.3);
  let river_mask = smoothstep(0.46, 0.84, l0.g * 0.56 + l0.r * 0.44);
  let fil_wisp = pow(smoothstep(0.42, 0.88, l0.b * 0.65 + l0.a * 0.35), 1.65);
  let dust_ism = skirt_env * river_mask * smoothstep(0.38, 0.80, l0.r * 0.55 + l0.g * 0.45) * 0.26;
  let gas_ism = skirt_env * fil_wisp * (0.35 + 0.65 * river_mask) * 0.085;
  if (dust_ism + gas_ism < 0.002) {
    return vec4f(0.0);
  }
  let dust_col = col_dust * dust_ism * (0.014 + 0.012 * l0.a) * vol_gain;
  let gas_col = col_gas * gas_ism * (0.55 + 0.45 * l0.b) * vol_gain;
  let ext = dust_ism * 1.15 + gas_ism * 0.25;
  return vec4f(dust_col + gas_col, ext);
}

fn march_ism_skirt(
  ro_rot: vec3f,
  rd_rot: vec3f,
  t0: f32,
  t1: f32,
  n_steps: i32,
  jitter: f32,
  inv_box: vec3f,
  salt: f32,
  col_gas: vec3f,
  col_dust: vec3f,
  vol_gain: f32,
  near_fade_edge: f32,
  accum_in: vec3f,
  transmit_in: f32,
) -> vec4f {
  if (t1 <= t0 + 1e-4 || n_steps <= 0 || transmit_in < 0.025) {
    return vec4f(accum_in, transmit_in);
  }
  var accum = accum_in;
  var transmit = transmit_in;
  let dt = (t1 - t0) / f32(n_steps);
  let jit = 0.25 + 0.50 * jitter;
  for (var i = 0; i < n_steps; i = i + 1) {
    if (transmit < 0.025) {
      break;
    }
    let t_s = t0 + (f32(i) + jit) * dt;
    let near_fade = smoothstep(0.002, near_fade_edge, t_s);
    if (near_fade <= 0.002) {
      continue;
    }
    let ism = eval_outer_ism_skirt(ro_rot + rd_rot * t_s, inv_box, salt, col_gas, col_dust, vol_gain);
    if (ism.w > 0.001) {
      accum = accum + transmit * ism.rgb * near_fade * dt;
      transmit = transmit * exp(-ism.w * near_fade * dt);
    }
  }
  return vec4f(accum, transmit);
}

fn render_baked_nebula(
  ro: vec3f,
  rd: vec3f,
  frag_xy: vec2f,
  opacity: f32,
  subkind: i32,
) -> vec4f {
  let vol_box = max(phenom.vol_box_gain.xyz, vec3f(0.25));
  let vol_gain = phenom.vol_box_gain.w;
  let salt = phenom.params_a.y;
  let time = phenom.params_a.x;
  let hero_yaw = select(0.42, 0.14, subkind == 7);
  let hero_pitch = select(-0.26, -0.08, subkind == 7);
  let fz = normalize(vec3f(
    sin(hero_yaw) * cos(hero_pitch),
    -sin(hero_pitch),
    cos(hero_yaw) * cos(hero_pitch),
  ));
  let fx = normalize(cross(vec3f(0.0, 1.0, 0.0), fz));
  let fy = normalize(cross(fz, fx));
  let ro_rot = vec3f(dot(ro, fx), dot(ro, fy), dot(ro, fz));
  let rd_rot = normalize(vec3f(dot(rd, fx), dot(rd, fy), dot(rd, fz)));

  let hit = intersect_box(ro_rot, rd_rot, vol_box);
  let t_box_0 = max(0.0, hit.x);
  let t_box_1 = hit.y;
  if (t_box_1 <= t_box_0 + 1e-4) {
    return vec4f(0.0);
  }

  let is_primary = phenom.hero_dir_light.w > 0.5;
  let cam_dist = length(ro);
  let jitter = ign_jitter_temporal(frag_xy, phenom.color_b.w);
  let near_fade_edge = clamp(cam_dist * 0.06, 0.004, 0.032);
  let inv_box = 1.0 / max(vol_box, vec3f(0.05));

  let star_vis = smoothstep(6.0, 1.8, cam_dist) * smoothstep(0.18, 0.45, opacity);
  let scatter_vis = select(0.0, smoothstep(6.0, 2.0, cam_dist) * smoothstep(0.18, 0.45, opacity), is_primary);

  var l_pos = array<vec3f, 3>(
    phenom.light0_pos_rad.xyz,
    phenom.light1_pos_rad.xyz,
    phenom.light2_pos_rad.xyz,
  );
  var l_rad = array<f32, 3>(
    max(phenom.light0_pos_rad.w, 0.05),
    max(phenom.light1_pos_rad.w, 0.05),
    max(phenom.light2_pos_rad.w, 0.05),
  );
  var l_col = array<vec3f, 3>(
    calibrate_nebula_swatch(phenom.light0_col_int.rgb),
    calibrate_nebula_swatch(phenom.light1_col_int.rgb),
    calibrate_nebula_swatch(phenom.light2_col_int.rgb),
  );
  var l_int = array<f32, 3>(
    phenom.light0_col_int.w,
    phenom.light1_col_int.w,
    phenom.light2_col_int.w,
  );
  var t_l = array<f32, 3>(0.0, 0.0, 0.0);
  var b_l = array<f32, 3>(0.0, 0.0, 0.0);
  var perp_xy = array<vec2f, 3>(vec2f(0.0), vec2f(0.0), vec2f(0.0));
  var drawn = array<bool, 3>(true, true, true);
  let cam_r_ax = phenom.camera_right_kind.xyz;
  let cam_u_ax = phenom.camera_up_subkind.xyz;
  for (var k = 0; k < 3; k = k + 1) {
    let tk = dot(l_pos[k] - ro, rd);
    let pv = (l_pos[k] - ro) - rd * max(tk, 0.0);
    t_l[k] = tk;
    b_l[k] = length(pv);
    perp_xy[k] = vec2f(dot(pv, cam_r_ax), dot(pv, cam_u_ax));
    drawn[k] = l_int[k] <= 0.001 || star_vis <= 0.01;
  }

  var accum = vec3f(0.0);
  var transmit = 1.0;

  for (var k = 0; k < 3; k = k + 1) {
    if (!drawn[k] && t_l[k] > 0.006 && t_l[k] <= t_box_0) {
      if (b_l[k] < 0.165) {
        accum = accum + transmit * eval_light_pocket_star_glare(b_l[k], perp_xy[k], l_col[k], l_int[k], cam_dist, star_vis);
      }
      drawn[k] = true;
    }
  }

  if (transmit >= 0.018) {
    let t_start = t_box_0;
    let t_end = t_box_1;

    let h0_c = phenom.hero0_center_gain.xyz;
    let h0_gain = phenom.hero0_center_gain.w;
    let h0_h = max(phenom.hero0_half_umin.xyz, vec3f(1e-4));
    let h0_umin = phenom.hero0_half_umin.w;
    let h0_umax = phenom.hero_tile_meta.x;
    let h0_active = is_primary && h0_gain > 0.001 && phenom.hero_tile_meta.z >= 0.5;
    var h0_hit = vec2f(1.0, -1.0);
    if (h0_active) {
      h0_hit = intersect_box(ro_rot - h0_c, rd_rot, h0_h);
    }
    let h0_has_hit = h0_active && h0_hit.y > max(0.0, h0_hit.x);

    let h1_c = phenom.hero1_center_gain.xyz;
    let h1_gain = phenom.hero1_center_gain.w;
    let h1_h = max(phenom.hero1_half_umin.xyz, vec3f(1e-4));
    let h1_umin = phenom.hero1_half_umin.w;
    let h1_umax = phenom.hero_tile_meta.y;
    let h1_active = is_primary && h1_gain > 0.001 && phenom.hero_tile_meta.z >= 1.5;
    var h1_hit = vec2f(1.0, -1.0);
    if (h1_active) {
      h1_hit = intersect_box(ro_rot - h1_c, rd_rot, h1_h);
    }
    let h1_has_hit = h1_active && h1_hit.y > max(0.0, h1_hit.x);
    let half_tex = max(phenom.hero_tile_meta.w, 1.0 / 512.0);
    let has_hero_vol = is_primary && phenom.hero_tile_meta.z >= 0.5;
    let l_dir_raw = phenom.hero_dir_light.xyz;
    let l_dir = select(vec3f(-0.16, 0.92, 0.34), normalize(l_dir_raw), dot(l_dir_raw, l_dir_raw) > 1e-4);

    let step_f = mix(68.0, 42.0, smoothstep(1.0, 6.5, cam_dist));
    let macro_div = select(step_f * 0.65, step_f, is_primary);
    let max_steps = i32(round(macro_div)) + 6;
    let base_dt = max((t_end - t_start) / macro_div, 0.006);

    let interior_density = 1.0;
    let interior_dust = 1.0;
    let has_hero_light = l_int[0] > 0.001;
    let closeup_t = select(0.0, smoothstep(0.42, 0.13, cam_dist), has_hero_vol);

    var t = t_start;
    for (var i = 0; i < max_steps; i = i + 1) {
      if (t >= t_end - 1e-5 || transmit < 0.014) {
        break;
      }

      let rem_steps = f32(max_steps - i);
      let rem_span = max(t_end - t, 0.0);
      let floor_dt = rem_span / rem_steps;
      var dt = base_dt;
      if (cam_dist < 2.2) {
        dt = min(base_dt * 1.15, max(0.010, t * 0.052));
      }
      var hero_blend = 0.0;
      var hero_dt = dt;
      let p_step = ro_rot + rd_rot * t;
      if (h0_has_hit && t >= h0_hit.x && t <= h0_hit.y) {
        let sw0 = hero_sphere_weight((p_step - h0_c) / h0_h);
        if (sw0 > 0.01) {
          let hdt0 = max(0.0022, min((h0_hit.y - h0_hit.x) / 24.0, max(t, 0.03) * 0.026));
          hero_dt = min(hero_dt, hdt0);
          hero_blend = max(hero_blend, smoothstep(0.01, 0.45, sw0));
        }
      }
      if (h1_has_hit && t >= h1_hit.x && t <= h1_hit.y) {
        let sw1 = hero_sphere_weight((p_step - h1_c) / h1_h);
        if (sw1 > 0.01) {
          let hdt1 = max(0.0040, min((h1_hit.y - h1_hit.x) / 22.0, max(t, 0.05) * 0.032));
          hero_dt = min(hero_dt, hdt1);
          hero_blend = max(hero_blend, smoothstep(0.01, 0.45, sw1));
        }
      }
      dt = mix(dt, hero_dt, hero_blend);
      let min_dt = mix(floor_dt * 0.82, floor_dt * 0.36, smoothstep(0.05, 0.55, hero_blend));
      dt = clamp(dt, min_dt, rem_span);
      let coarse_t = smoothstep(0.055, 0.22, dt);
      let step_jit = mix(jitter, 0.32 + 0.36 * jitter, coarse_t);
      let t1 = t + dt;
      let t_s = t + dt * step_jit;

      for (var k = 0; k < 3; k = k + 1) {
        if (!drawn[k] && t_l[k] > 0.006 && t_l[k] <= t1) {
          if (b_l[k] < 0.165) {
            accum = accum + transmit * eval_light_pocket_star_glare(b_l[k], perp_xy[k], l_col[k], l_int[k], cam_dist, star_vis);
          }
          drawn[k] = true;
        }
      }

      let near_fade = smoothstep(0.002, near_fade_edge, t_s);
      if (near_fade <= 0.002) {
        t = t1;
        continue;
      }

      let p_l = ro_rot + rd_rot * t_s;
      let uvw_box = clamp(p_l * inv_box * 0.5 + vec3f(0.5), vec3f(0.0), vec3f(1.0));
      let uvw = vec3f(uvw_box.x, 1.0 - uvw_box.y, uvw_box.z);
      let r_e_l = length(p_l * inv_box);

      var w_h0 = 0.0;
      var h0_local = vec3f(0.0);
      if (h0_has_hit && t_s >= h0_hit.x && t_s <= h0_hit.y) {
        h0_local = (p_l - h0_c) / h0_h;
        w_h0 = hero_sphere_weight(h0_local);
      }
      var w_h1 = 0.0;
      var h1_local = vec3f(0.0);
      if (h1_has_hit && t_s >= h1_hit.x && t_s <= h1_hit.y) {
        h1_local = (p_l - h1_c) / h1_h;
        w_h1 = hero_sphere_weight(h1_local);
      }

      let occ_s = textureSampleLevel(baked_occ_tex, baked_vol_sampler, uvw, 0.0).r;
      if (occ_s < 0.01 && w_h0 <= 0.001 && w_h1 <= 0.001) {
        t = min(t_end, t + min(dt * 2.2, 0.11));
        continue;
      }

      let warp = (sample_lut(p_l * 0.95, salt).rgb - vec3f(0.5)) * 0.045;
      let uvw_w = clamp(uvw + warp, vec3f(0.0), vec3f(1.0));

      let phys_coarse = textureSampleLevel(baked_phys_tex, baked_vol_sampler, uvw_w, 0.0);
      let is_empty_macro = phys_coarse.r + phys_coarse.g < 0.006 && w_h0 <= 0.001 && w_h1 <= 0.001;
      if (is_empty_macro) {
        t = min(t_end, t + min(dt * 1.6, 0.10));
        continue;
      }

      let w_meso = smoothstep(6.2, 1.4, t_s);
      let w_micro = smoothstep(2.6, 0.25, t_s);
      let w_ultra = smoothstep(0.90, 0.08, t_s);
      let w_nano = smoothstep(0.38, 0.04, t_s);
      var w_billow = 0.5;
      var w_fil = 0.5;
      var uvw_fine = uvw_w;
      var fine_warp = vec3f(0.0);
      var phys = phys_coarse;
      if (w_meso > 0.02) {
        let m0 = sample_lut(p_l * 2.8, salt + 19.3);
        w_billow = m0.g * 0.60 + m0.r * 0.40;
        w_fil = m0.b;
        fine_warp = (m0.rgb - vec3f(0.5)) * (0.030 * w_meso);
        if (w_micro > 0.02) {
          let m1 = sample_lut(
            p_l * 7.2 + (m0.rgb - vec3f(0.5)) * 0.34 + vec3f(time * 0.003, 0.0, -time * 0.002),
            salt + 53.7,
          );
          fine_warp = fine_warp + (m1.rgb - vec3f(0.5)) * (0.015 * w_micro);
          w_billow = mix(w_billow, m1.g * 0.56 + m1.a * 0.44, 0.58 * w_micro);
          w_fil = mix(w_fil, m1.b * 0.65 + m1.a * 0.35, 0.58 * w_micro);
          if (w_ultra > 0.02 && is_primary) {
            let m2 = sample_lut(p_l * 17.5 + (m1.rgb - vec3f(0.5)) * 0.26, salt + 89.1);
            let fold2 = 1.0 - abs(2.0 * m2.r - 1.0);
            w_billow = mix(w_billow, m2.g * 0.52 + m2.a * 0.48, 0.56 * w_ultra);
            w_fil = mix(w_fil, fold2 * 0.52 + m2.b * 0.48, 0.58 * w_ultra);
            if (w_nano > 0.02) {
              let m3 = sample_lut(p_l * 38.0 + (m2.rgb - vec3f(0.5)) * 0.24, salt + 131.7);
              let fold3 = 1.0 - abs(2.0 * m3.r - 1.0);
              fine_warp = fine_warp + (m3.rgb - vec3f(0.5)) * (0.006 * w_nano);
              w_billow = mix(w_billow, m3.g * 0.50 + m3.a * 0.50, 0.48 * w_nano);
              w_fil = mix(w_fil, fold3 * 0.56 + m3.b * 0.44, 0.52 * w_nano);
            }
          }
        }
        uvw_fine = clamp(uvw_w + fine_warp, vec3f(0.0), vec3f(1.0));
        phys = textureSampleLevel(baked_phys_tex, baked_vol_sampler, uvw_fine, 0.0);
      }

      var h0_mat = 0.0;
      if (w_h0 > 0.001) {
        let h0_phys = sample_hero_atlas(h0_local, h0_umin, h0_umax, half_tex, fine_warp * 0.015);
        let h0_d = min(h0_phys.r * h0_gain, 1.55) * w_h0;
        let h0_g = min(h0_phys.g * h0_gain, 1.45) * w_h0;
        let h0_r = min(h0_phys.a * h0_gain, 1.45) * w_h0;
        h0_mat = smoothstep(0.01, 0.14, h0_d);
        phys.r = max(phys.r, h0_d);
        phys.g = max(phys.g * (1.0 - 0.96 * smoothstep(0.08, 0.35, h0_d)), h0_g);
        phys.b = mix(phys.b, h0_phys.b, smoothstep(0.05, 0.35, h0_d));
        phys.a = max(phys.a, h0_r);
      }
      var h1_mat = 0.0;
      if (w_h1 > 0.001) {
        let h1_phys = sample_hero_atlas(h1_local, h1_umin, h1_umax, half_tex, fine_warp * 0.04);
        let h1_d = min(h1_phys.r * h1_gain, 1.55) * w_h1;
        let h1_g = min(h1_phys.g * h1_gain, 1.45) * w_h1;
        let h1_r = min(h1_phys.a * h1_gain, 1.45) * w_h1;
        h1_mat = smoothstep(0.01, 0.16, h1_d + h1_g * 0.65);
        phys.r = max(phys.r * (1.0 - 0.85 * h1_mat), h1_d);
        phys.g = max(phys.g * (1.0 - 0.55 * h1_mat), h1_g) * (1.0 - 0.98 * smoothstep(0.06, 0.28, h1_d));
        phys.b = mix(phys.b, h1_phys.b, h1_mat);
        phys.a = max(phys.a, h1_r);
      }

      let dust = phys.r;
      let gas = phys.g;
      if (dust + gas < 0.008) {
        t = t1;
        continue;
      }

      let light = phys.b;
      let rim = phys.a;
      var tint_s = textureSampleLevel(baked_tint_tex, baked_vol_sampler, uvw_fine, 0.0);
      if (phenom.color_c.w > 0.5) {
        if (h0_mat > 0.01 && w_h0 > 0.01) {
          let h0_ts = sample_hero_tint_atlas(h0_local, h0_umin, h0_umax, half_tex, fine_warp * 0.015);
          tint_s = mix(tint_s, h0_ts, clamp(h0_mat * w_h0 * 1.15, 0.0, 1.0));
        }
        if (h1_mat > 0.01 && w_h1 > 0.01) {
          let h1_ts = sample_hero_tint_atlas(h1_local, h1_umin, h1_umax, half_tex, fine_warp * 0.04);
          tint_s = mix(tint_s, h1_ts, clamp(h1_mat * w_h1 * 1.15, 0.0, 1.0));
        }
      }
      let tint = calibrate_nebula_swatch(tint_s.rgb);
      let bounce = tint_s.a;

      let dust_skin = smoothstep(0.02, 0.14, dust) * (1.0 - smoothstep(0.18, 0.40, dust));
      let erode_k = 0.58 * max(w_meso * 0.50, max(w_micro, max(w_ultra, w_nano)));
      let dust_core_keep = smoothstep(0.58, 0.96, dust);
      let dust_ek = erode_k * (1.0 - 0.60 * dust_core_keep) * (1.0 - 0.58 * h0_mat);
      let dust_e = clamp(
        (dust - dust_ek * (1.0 - w_billow) * 1.10) / max(1.0 - dust_ek * 0.68, 0.32),
        0.0,
        1.35,
      );
      let gas_noise = w_billow * 0.52 + w_fil * 0.48;
      let gas_eroded = clamp(
        (gas - erode_k * (1.0 - gas_noise) * 0.95) / max(1.0 - erode_k * 0.62, 0.38),
        0.0,
        1.55,
      );
      let gas_edge = smoothstep(0.03, 0.24, gas_eroded) * (1.0 - smoothstep(0.14, 0.45, dust_e));
      let ridge_tendril = pow(w_fil, 2.2) * max(w_micro, max(w_ultra, w_nano)) * 0.50 * gas_edge;
      let gas_e = gas_eroded + ridge_tendril * (0.28 + 0.72 * light);
      let rim_e = pow(rim, 1.35) * (0.45 + 0.85 * pow(w_fil, 1.45)) * smoothstep(0.02, 0.14, dust_e) * (1.0 - smoothstep(0.18, 0.42, dust_e));

      var live_lit = light;
      if (has_hero_vol && dust_e > 0.05 && cam_dist < 4.5 && opacity > 0.20 && transmit > 0.05) {
        let use_h0 = h0_mat > 0.12;
        let use_h1 = !use_h0 && h1_mat > 0.12;
        if (use_h0 || use_h1) {
          let s_base = select(0.028, 0.018, use_h0);
          let hc = select(h1_c, h0_c, use_h0);
          let hh = select(h1_h, h0_h, use_h0);
          let h_umin = select(h1_umin, h0_umin, use_h0);
          let h_umax = select(h1_umax, h0_umax, use_h0);
          let h_gain = select(h1_gain, h0_gain, use_h0);
          let d1 = sample_dust_shadow_fast(p_l + l_dir * (s_base * 0.80), inv_box, 1, hc, hh, h_umin, h_umax, h_gain, half_tex);
          let d2 = sample_dust_shadow_fast(p_l + l_dir * (s_base * 2.15), inv_box, 1, hc, hh, h_umin, h_umax, h_gain, half_tex);
          let d3 = sample_dust_shadow_fast(p_l + l_dir * (s_base * 5.20), inv_box, 1, hc, hh, h_umin, h_umax, h_gain, half_tex);
          let d4 = sample_dust_shadow_fast(p_l + l_dir * (s_base * 11.5), inv_box, 1, hc, hh, h_umin, h_umax, h_gain, half_tex);
          let shadow_k = select(3.4, 6.8, use_h0);
          let tau_l = (d1 * 0.8 + d2 * 1.4 + d3 * 2.2 + d4 * 3.0) * s_base * shadow_k * mix(0.72, 1.24, w_billow);
          live_lit = 0.62 * exp(-tau_l * 4.2) + 0.38 * exp(-tau_l * 0.72);
        }
      }
      let total_lit = live_lit * (0.35 + 0.65 * light);

      let p_w = ro + rd * t_s;
      var star_vec = normalize(vec3f(0.25, 0.82, 0.50));
      if (has_hero_light) {
        let lv0 = l_pos[0] - p_w;
        if (dot(lv0, lv0) > 1e-6) {
          star_vec = normalize(lv0);
        }
      }
      let hg = schlick_hg_dual(dot(rd, -star_vec));
      let powder = 1.0 - 0.78 * exp(-dust_e * 5.2);

      let tint_rich = pow(max(tint, vec3f(0.0)), vec3f(1.16));
      let gas_col = tint_rich * gas_e * (0.24 + 1.12 * light + 0.20 * bounce) * vol_gain;

      let hero_mat = max(h0_mat, h1_mat);
      let h0_rim_gate = select(1.0, mix(1.0, smoothstep(-0.34, 0.10, h0_local.y), h0_mat), subkind == 7);
      let grazing = pow(smoothstep(0.03, 0.11, dust_e) * (1.0 - smoothstep(0.11, 0.19, dust_e)), 1.65);
      let live_rim = select(0.0, grazing * hero_mat * (1.0 - coarse_t) * h0_rim_gate * pow(live_lit, 2.0) * (0.55 + 1.15 * pow(w_fil, 1.35)), has_hero_vol);
      let optical_rim_tint = mix(tint_rich * 1.35 + vec3f(0.20, 0.06, 0.015), vec3f(1.0, 0.64, 0.34), 0.48);
      let ir_silver_tint = vec3f(1.0, 0.72, 0.40);
      let ir_rim_w = closeup_t * 0.55 * grazing;
      let rim_tint = mix(optical_rim_tint, ir_silver_tint, ir_rim_w);
      let close_rim_boost = 1.0 + closeup_t * 3.4 * h0_mat;
      let rim_col = rim_tint * (rim_e * 0.48 * (1.0 - 0.55 * coarse_t) + live_rim * 0.90 * close_rim_boost) * pow(total_lit, 1.45) * (0.82 + 0.65 * hg) * vol_gain;

      let macro_ext_fine = mix(0.28, 1.0, smoothstep(0.08, 0.50, dust_e));
      let macro_ext_coarse = mix(0.22, 0.72, smoothstep(0.10, 0.62, dust_e));
      let macro_ext_knee = mix(macro_ext_fine, macro_ext_coarse, coarse_t);
      let dust_ext_scale = mix(mix(9.5 * macro_ext_knee, 64.0, h1_mat), 92.0, h0_mat);
      // Deep smoky chocolate-umber molecular ocean across macro ridges while keeping the iconic
      // Barnard 33 silhouette (`h0_mat`) razor-dark charcoal against the bright ionizing crest.
      let macro_dust_albedo = mix(tint_rich * vec3f(0.018, 0.009, 0.006), vec3f(0.014, 0.0065, 0.0045), 0.72);
      let hero_dust_albedo = select(vec3f(0.004, 0.002, 0.0018), vec3f(0.0014, 0.0006, 0.0005), subkind == 7);
      let base_dust_albedo = mix(macro_dust_albedo, hero_dust_albedo, select(hero_mat, h0_mat, subkind == 7));
      let peak_mask = hero_mat * grazing * smoothstep(0.24, 0.68, total_lit) * smoothstep(0.32, 0.78, w_billow);
      let crag_ridge = pow(w_billow * 0.60 + w_fil * 0.40, 1.50);
      let crest_warm_albedo = vec3f(0.32, 0.09, 0.022);
      let ir_sub = select(0.10, 0.48, subkind == 7);
      let dust_albedo = mix(base_dust_albedo, crest_warm_albedo, peak_mask * ir_sub * (0.25 + 0.65 * closeup_t));
      let close_ir_scatter = closeup_t * ir_sub * (0.010 + 0.12 * peak_mask * crag_ridge) * (dust_ext_scale / 14.0);
      let macro_scatter_soft = mix(0.24, 0.52, hero_mat);
      let dust_scatter =
        (0.0014 * macro_scatter_soft + close_ir_scatter) * pow(total_lit, 1.35) * powder * (0.42 + 0.68 * hg)
        + (0.00006 * macro_scatter_soft + 0.0014 * closeup_t * ir_sub) * bounce;
      let dust_col = dust_albedo * dust_e * dust_scatter * vol_gain;

      var pocket_col = vec3f(0.0);
      if (scatter_vis > 0.02 && (gas_e > 0.015 || dust_e > 0.025)) {
        // Weight pocket scattering heavily by self-shadowing (`total_lit`) on opaque dust walls so
        // nearby stars never turn dark molecular dust continents into bright tan sponges.
        let dust_pocket_w = dust_e * (0.02 + 0.22 * pow(total_lit, 2.2)) * (1.0 - 0.85 * smoothstep(0.15, 0.52, dust_e));
        for (var k = 0; k < 3; k = k + 1) {
          if (l_int[k] > 0.001) {
            pocket_col = pocket_col + eval_light_pocket_scatter(p_w, rd, l_pos[k], l_rad[k], l_col[k], l_int[k], dust_pocket_w, gas_e * 0.44, w_fil, powder);
          }
        }
        pocket_col = pocket_col * scatter_vis;
      }

      let step_col = (gas_col + rim_col + dust_col + pocket_col * (0.04 + 0.008 * dust_e)) * (interior_density * near_fade);
      let sigma_ext = (dust_e * dust_ext_scale * interior_dust + gas_e * 0.44) * near_fade;
      accum = accum + transmit * step_col * dt;
      transmit = transmit * exp(-sigma_ext * dt);
      t = t1;
      if (transmit < 0.018) {
        break;
      }
    }
  }

  for (var k = 0; k < 3; k = k + 1) {
    if (!drawn[k] && t_l[k] > 0.006 && t_l[k] <= t_box_1 + 0.18 && b_l[k] < 0.165) {
      accum = accum + transmit * eval_light_pocket_star_glare(b_l[k], perp_xy[k], l_col[k], l_int[k], cam_dist, star_vis);
    }
  }

  let alpha = clamp(1.0 - transmit, 0.0, 1.0);
  return vec4f(hdr_nebula_tonemap(accum), alpha);
}

fn render_nebula(ro: vec3f, rd: vec3f, frag_xy: vec2f, opacity: f32) -> vec4f {
  let subkind = i32(round(phenom.camera_up_subkind.w));
  if (opacity < 0.012 || subkind == 14) {
    return vec4f(0.0);
  }
  if (phenom.vol_box_gain.w > 0.001) {
    return render_baked_nebula(ro, rd, frag_xy, opacity, subkind);
  }
  let hit = intersect_sphere(ro, rd, 3.15);
  if (hit.y < 0.0 || hit.x > hit.y) {
    return vec4f(0.0);
  }
  let t_start = max(0.0, hit.x);
  let t_end = hit.y;
  let is_primary = phenom.hero_dir_light.w > 0.5;
  let cam_dist = length(ro);
  let exterior_t = smoothstep(0.12, 2.45, cam_dist);
  let prim_steps = i32(round(mix(48.0, 32.0, smoothstep(1.2, 6.0, cam_dist))));
  let steps = select(max(20, prim_steps - 12), prim_steps, is_primary);
  let near_focus = smoothstep(3.8, 0.18, cam_dist) * 0.78;
  let jitter = ign_jitter_temporal(frag_xy, phenom.color_b.w);

  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let cavity = clamp(phenom.params_a.z, 0.05, 0.65);
  let gas_density = phenom.params_a.w;
  let dust_density = phenom.params_b.x;
  let noise_scale = max(1.0, phenom.params_b.y);
  let warp_strength = phenom.params_b.z;
  let radius_ly = max(phenom.color_a.w, 0.05);

  let col_a = calibrate_nebula_swatch(phenom.color_a.rgb);
  let col_b = calibrate_nebula_swatch(phenom.color_b.rgb);
  let col_c = calibrate_nebula_swatch(phenom.color_c.rgb);

  let star_vis = smoothstep(5.5, 1.8, cam_dist) * smoothstep(0.18, 0.45, opacity);
  let scatter_vis = select(0.0, smoothstep(5.5, 2.0, cam_dist) * smoothstep(0.18, 0.45, opacity), is_primary);

  var l_pos = array<vec3f, 3>(
    phenom.light0_pos_rad.xyz,
    phenom.light1_pos_rad.xyz,
    phenom.light2_pos_rad.xyz,
  );
  var l_rad = array<f32, 3>(
    max(phenom.light0_pos_rad.w, 0.05),
    max(phenom.light1_pos_rad.w, 0.05),
    max(phenom.light2_pos_rad.w, 0.05),
  );
  var l_col = array<vec3f, 3>(
    calibrate_nebula_swatch(phenom.light0_col_int.rgb),
    calibrate_nebula_swatch(phenom.light1_col_int.rgb),
    calibrate_nebula_swatch(phenom.light2_col_int.rgb),
  );
  var l_int = array<f32, 3>(
    phenom.light0_col_int.w,
    phenom.light1_col_int.w,
    phenom.light2_col_int.w,
  );
  var t_l = array<f32, 3>(0.0, 0.0, 0.0);
  var b_l = array<f32, 3>(0.0, 0.0, 0.0);
  var perp_xy = array<vec2f, 3>(vec2f(0.0), vec2f(0.0), vec2f(0.0));
  var drawn = array<bool, 3>(true, true, true);
  let cam_r_ax = phenom.camera_right_kind.xyz;
  let cam_u_ax = phenom.camera_up_subkind.xyz;
  for (var k = 0; k < 3; k = k + 1) {
    let tk = dot(l_pos[k] - ro, rd);
    let pv = (l_pos[k] - ro) - rd * max(tk, 0.0);
    t_l[k] = tk;
    b_l[k] = length(pv);
    perp_xy[k] = vec2f(dot(pv, cam_r_ax), dot(pv, cam_u_ax));
    drawn[k] = l_int[k] <= 0.001 || star_vis <= 0.01;
  }

  // Keep deep interiors luminous & tactile rather than diluting into thin pastel fog inside `< 1.2 R`.
  let interior_density = mix(0.86, 1.0, smoothstep(0.08, 1.15, cam_dist));
  let interior_dust = mix(0.92, 1.0, smoothstep(0.08, 1.05, cam_dist));
  let near_fade_edge = mix(0.018, 0.12, exterior_t);

  var accum = vec3f(0.0);
  var transmit = 1.0;

  for (var i = 0; i < steps; i = i + 1) {
    let u0 = f32(i) / f32(steps);
    let u1 = f32(i + 1) / f32(steps);
    let s0 = mix(u0, 0.16 * u0 + 0.84 * u0 * u0, near_focus);
    let s1 = mix(u1, 0.16 * u1 + 0.84 * u1 * u1, near_focus);
    let t0 = t_start + (t_end - t_start) * s0;
    let t1 = t_start + (t_end - t_start) * s1;
    let dt = max(t1 - t0, 1e-5);
    let t = mix(t0, t1, jitter);

    for (var k = 0; k < 3; k = k + 1) {
      if (!drawn[k] && t_l[k] > 0.006 && t_l[k] <= t1) {
        if (b_l[k] < 0.165) {
          accum = accum + transmit * eval_light_pocket_star_glare(b_l[k], perp_xy[k], l_col[k], l_int[k], cam_dist, star_vis);
        }
        drawn[k] = true;
      }
    }

    let near_fade = smoothstep(0.004, near_fade_edge, t);
    if (near_fade <= 0.002) {
      continue;
    }
    let p = ro + rd * t;
    let r = length(p);

    let s = eval_nebula_sample(
      p, r, t, subkind, cavity, gas_density, dust_density,
      noise_scale, warp_strength, time, salt, radius_ly,
    );

    if (s.emit > 0.006 || s.dust > 0.006) {
      let struct_t = clamp(
        (r - cavity) / max(0.30, 1.95 - cavity) * 0.56 + (1.0 - s.fil) * 0.24 + s.wall * 0.22 - 0.10,
        0.0,
        1.0,
      );
      var base_col = select(
        mix(col_b, col_c, (struct_t - 0.5) * 2.0),
        mix(col_a, col_b, struct_t * 2.0),
        struct_t < 0.5,
      );
      if (subkind == 7 || subkind == 8) {
        let wall_grad = clamp(0.35 - p.y * 0.55 + s.dust * 0.22 - s.fil * 0.18, 0.0, 1.0);
        let halpha_wall = mix(col_a, col_b, clamp(s.fil * 0.75 + 0.15, 0.0, 1.0));
        let dust_shoulder = mix(col_b, mix(col_c, vec3f(0.45, 0.14, 0.05), 0.45), smoothstep(0.42, 0.92, wall_grad));
        base_col = mix(halpha_wall, dust_shoulder, smoothstep(0.25, 0.82, wall_grad));
      }
      if (s.refl > 0.01) {
        base_col = mix(base_col, vec3f(0.38, 0.74, 1.0), s.refl * 0.88);
      }

      // 2-tap multi-scale directional self-shadowing + Beer-Powder backlit translucent dust rims.
      let base_shadow = 0.44 + 0.44 * s.wall;
      var shadow_t = base_shadow;
      var rim_boost = 0.0;
      let shadow_w = select(0.0, smoothstep(5.4, 2.4, t) * smoothstep(0.20, 0.45, opacity), is_primary);
      let light_dir = select(
        select(
          select(vec3f(0.0, 1.0, 0.0), -p / max(r, 1e-4), r > 0.05),
          normalize(vec3f(0.22, 0.94, -0.24)),
          subkind == 1,
        ),
        normalize(vec3f(0.06, 0.88, -0.46)),
        subkind == 7 || subkind == 8,
      );
      if (shadow_w > 0.05 && (s.emit > 0.010 || s.dust > 0.015)) {
        let step1 = 0.045 * clamp(t, 0.18, 1.40);
        let lp1 = p + light_dir * step1;
        let sl_lut1 = sample_lut(lp1 * (noise_scale * 0.24), salt + 11.7);
        let sl_den1 = (sl_lut1.r * 0.52 + sl_lut1.g * 0.48) * smoothstep(2.95, 0.45, length(lp1));

        let lp2 = p + light_dir * 0.24;
        let sl_lut2 = sample_lut(lp2 * (noise_scale * 0.24), salt + 11.7);
        let sl_den2 = (sl_lut2.r * 0.55 + sl_lut2.g * 0.45) * smoothstep(2.95, 0.45, length(lp2));

        let macro_od = sl_den2 * (0.48 * gas_density + 1.55 * dust_density);
        let dir_shadow = exp(-macro_od);
        let dir_rim = clamp((s.emit * 0.85 + s.dust * 0.65 - sl_den1 * (gas_density + dust_density * 0.55)) * 1.65, 0.0, 1.15);
        shadow_t = mix(base_shadow, dir_shadow, shadow_w);
        rim_boost = dir_rim * shadow_w;
      }

      // Henyey-Greenstein forward/backlit scattering (Schlick fast path) + Beer-Powder thin-edge luminescence
      let hg = schlick_hg(dot(rd, -light_dir));
      let powder = 1.0 - 0.62 * exp(-s.dust * 2.2);

      var pocket_col = vec3f(0.0);
      if (scatter_vis > 0.02 && (s.emit > 0.012 || s.dust > 0.020)) {
        for (var k = 0; k < 3; k = k + 1) {
          if (l_int[k] > 0.001) {
            pocket_col = pocket_col + eval_light_pocket_scatter(p, rd, l_pos[k], l_rad[k], l_col[k], l_int[k], s.dust, s.emit, s.fil, powder);
          }
        }
        pocket_col = pocket_col * scatter_vis;
      }

      let dust_screen = exp(-s.dust * 1.32 * interior_dust);
      let rim_tint = mix(col_a, vec3f(0.95, 0.84, 0.72), 0.36);
      let ionized_rim = rim_tint * (rim_boost * (0.75 + 0.55 * powder) + pow(s.fil, 1.55) * 0.30) * shadow_t * hg;
      let scatter_col = (base_col * (0.20 + 0.98 * shadow_t * mix(1.0, hg, 0.35)) + ionized_rim * 0.92 + pocket_col * 0.72) * dust_screen
        + vec3f(0.45, 0.76, 1.0) * s.refl * 0.54;

      let sigma_e = s.emit * 1.12 * interior_density * near_fade;
      let raw_sigma_d = s.dust * 2.45 * interior_dust;
      let sigma_d = select(raw_sigma_d, 1.85 + (raw_sigma_d - 1.85) * 0.32, raw_sigma_d > 1.85) * near_fade;
      let step_ext = sigma_e * 0.55 + sigma_d;
      let step_a = 1.0 - exp(-sigma_e * dt);
      accum = accum + transmit * scatter_col * step_a;
      transmit = transmit * exp(-step_ext * dt);
      if (transmit < 0.015) {
        break;
      }
    }
  }

  for (var k = 0; k < 3; k = k + 1) {
    if (!drawn[k] && t_l[k] > 0.006 && t_l[k] <= t_end + 0.12 && b_l[k] < 0.165) {
      accum = accum + transmit * eval_light_pocket_star_glare(b_l[k], perp_xy[k], l_col[k], l_int[k], cam_dist, star_vis);
    }
  }

  // Fallback planetary progenitor star when no light pocket was packed
  let is_planetary = subkind == 2 || subkind == 10;
  var core_glow = 0.0;
  if (is_planetary && l_int[0] <= 0.001 && cam_dist < 5.5) {
    let t_core = max(0.0, -dot(ro, rd));
    let core_dist = length(ro + rd * t_core);
    let core_fade = smoothstep(0.35, 1.8, cam_dist) * (1.0 - smoothstep(3.2, 5.5, cam_dist));
    core_glow = exp(-core_dist * core_dist * 64.0) * 0.65 * core_fade;
    accum = accum + col_a * core_glow * transmit;
  }

  let alpha = min(clamp(1.0 - transmit + core_glow * 0.35, 0.0, 1.0), mix(0.94, 1.0, exterior_t));
  return vec4f(hdr_nebula_tonemap(accum), alpha);
}

// Shared relativistic Doppler factor & radial tinting for accretion disc plane and flared slab.
fn accretion_doppler_tint(
  rad: f32,
  r_in: f32,
  r_out: f32,
  pos_xz: vec2f,
  ray_dir: vec3f,
) -> vec4f {
  let tangent = normalize(vec3f(-pos_xz.y, 0.0, pos_xz.x));
  let beta = clamp(0.56 / sqrt(max(rad / r_in, 1.0)), 0.0, 0.68);
  let doppler = clamp(1.0 + beta * dot(-ray_dir, tangent), 0.30, 2.50);
  let rad_t = clamp((rad - r_in) / max(0.2, r_out - r_in), 0.0, 1.0);
  var tint = mix(phenom.color_a.rgb, phenom.color_b.rgb, pow(rad_t, 0.72));
  let approach_t = clamp((doppler - 1.0) * 1.1, 0.0, 1.0);
  let recede_t = clamp((1.0 - doppler) * 1.4, 0.0, 1.0);
  tint = mix(tint, vec3f(0.86, 0.94, 1.0), approach_t * 0.64);
  tint = mix(tint, vec3f(0.76, 0.14, 0.03), recede_t * 0.74);
  return vec4f(tint, doppler);
}

// Evaluate one equatorial crossing of the black-hole accretion disc at `hit_p`.
fn sample_accretion_crossing(
  hit_p: vec3f,
  ray_dir: vec3f,
  r_s: f32,
  r_in: f32,
  r_out: f32,
  subkind: i32,
  spin: f32,
  accretion_opacity: f32,
  time: f32,
  salt: f32,
) -> vec4f {
  let rad = length(hit_p.xz);
  if (rad < r_in || rad > r_out) {
    return vec4f(0.0);
  }

  let theta = atan2(hit_p.z, hit_p.x);
  // Differentially sheared Keplerian plasma streamlines with f32-safe dual-phase MHD advection
  let omega_shear = 4.2 / sqrt(max(rad, r_in));
  let spin_rate = 0.45 + 0.50 * spin;
  let rot_phase = fract(time * spin_rate * 0.083) * 6.2831853;
  let ang = theta + omega_shear - rot_phase;
  let ph_d = dual_phase_phenom(time * spin_rate * 0.09);
  let swirl_p_a = vec3f(
    cos(ang) * (rad * 0.44),
    rad * 0.58 - ph_d.x * 0.24,
    sin(ang) * (rad * 0.44),
  );
  let swirl_p_b = vec3f(
    swirl_p_a.x,
    rad * 0.58 - ph_d.y * 0.24,
    swirl_p_a.z,
  );
  let lut = mix(
    sample_lut(swirl_p_a * 1.45, salt + 3.1),
    sample_lut(swirl_p_b * 1.45, salt + 3.51),
    ph_d.z,
  );
  let lut_fine = mix(
    sample_lut(swirl_p_a * 3.1 + vec3f(0.23, 0.41, 0.17), salt + 17.9),
    sample_lut(swirl_p_b * 3.1 + vec3f(0.23, 0.41, 0.17), salt + 18.31),
    ph_d.z,
  );

  let view_grazing = smoothstep(0.03, 0.24, abs(ray_dir.y));
  let conc_phase = fract(time * 0.18) * 6.2831853;
  let concentric = mix(0.72, 0.42 + 0.58 * sin(rad * 26.0 + lut.r * 5.2 - conc_phase), view_grazing);
  var spiral_fil = smoothstep(0.24, 0.82, mix(lut.b, lut.r, 0.38) * 0.65 + lut_fine.b * 0.35);
  spiral_fil = pow(spiral_fil, 1.25);
  var radial_env = smoothstep(r_in, r_in + 0.11, rad) * smoothstep(r_out, r_out * 0.48, rad);

  if (subkind == 2) {
    // Sgr A*: dimmer, more turbulent patchy magnetized plasma torus
    spiral_fil = smoothstep(0.30, 0.84, lut.g * 0.55 + lut_fine.b * 0.45);
  } else if (subkind == 3) {
    // Tidal disruption: asymmetric eccentric spiral tail
    let ecc = 0.65 + 0.45 * cos(theta - 0.9 - rad * 1.6);
    radial_env = radial_env * ecc;
  }

  let dt_res = accretion_doppler_tint(rad, r_in, r_out, hit_p.xz, ray_dir);
  let doppler = dt_res.w;
  let beaming = pow(doppler, 2.85);
  let grav_red = sqrt(clamp(1.0 - r_s / max(rad, r_s * 1.05), 0.06, 1.0));

  let style_boost = select(1.15, 1.45, subkind == 1);
  let intensity = radial_env * (0.28 + 1.05 * spiral_fil * concentric) * beaming * grav_red * accretion_opacity * style_boost;
  let alpha = clamp(radial_env * (0.22 + 0.78 * spiral_fil) * accretion_opacity, 0.0, 0.90);
  return vec4f(dt_res.rgb * intensity, alpha);
}

fn render_black_hole(ro: vec3f, rd: vec3f) -> vec4f {
  let subkind = i32(round(phenom.camera_up_subkind.w));
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let spin = clamp(phenom.params_a.z, 0.0, 0.999);
  let accretion_opacity = phenom.params_a.w;
  let jet_strength = phenom.params_b.x;
  let inc = phenom.params_b.y;
  let disk_r = clamp(phenom.params_b.z * 0.28, 1.35, 2.25);

  let ro_t = rotate_tilt_x(ro, -inc);
  let rd_t = normalize(rotate_tilt_x(rd, -inc));

  let r_s = 0.24;
  let r_ph = 0.36;
  let r_in = 0.42;

  // Advance ray onto the strong-gravity bounding sphere if camera is far out
  let outer_r = max(2.85, disk_r + 0.85);
  var p = ro_t;
  let r0 = length(p);
  if (r0 > outer_r) {
    let outer = intersect_sphere(ro_t, rd_t, outer_r - 0.02);
    if (outer.x > outer.y || outer.y < 0.0) {
      return vec4f(0.0);
    }
    p = ro_t + rd_t * max(0.0, outer.x);
  }
  var v = rd_t;

  var accum = vec3f(0.0);
  var transmit = 1.0;
  var captured = false;
  var min_r = length(p);
  var min_v = v;
  var jet_accum = vec3f(0.0);
  let spin_rate_v = 0.45 + 0.50 * spin;
  let v_rot_phase = fract(time * spin_rate_v * 0.083) * 6.2831853;
  let ph_j = dual_phase_phenom(time * 0.24);
  let jet_rot_phase = fract(time * 0.28) * 6.2831853;

  // Curved-ray Schwarzschild geodesic integration: deflects null rays around mass -> creates
  // upper/lower warped lensed images of the back of the accretion disc + Einstein photon ring.
  for (var step = 0; step < 84; step = step + 1) {
    let r = length(p);
    if (r < r_s) {
      captured = true;
      break;
    }
    if (r > outer_r + 0.25 && dot(p, v) > 0.0) {
      break;
    }
    if (r < min_r) {
      min_r = r;
      min_v = v;
    }

    let ds = mix(
      clamp(r * 0.068, 0.016, 0.11),
      clamp(r * 0.14, 0.09, 0.32),
      smoothstep(1.05, 1.65, r),
    );
    let h = cross(p, v);
    let h2 = dot(h, h);
    let accel = -1.5 * r_s * h2 / pow(max(r, 0.1), 5.0);
    let next_v = normalize(v + p * (accel * ds));
    let next_p = p + (v + next_v) * (0.5 * ds);

    // Crossed equatorial plane y = 0 -> primary front disc OR gravitationally lensed rear arch!
    if ((p.y * next_p.y <= 0.0) && (abs(next_p.y - p.y) > 1e-6)) {
      let t_cross = abs(p.y) / (abs(p.y) + abs(next_p.y));
      let hit_p = mix(p, next_p, t_cross);
      let d_sample = sample_accretion_crossing(
        hit_p, next_v, r_s, r_in, disk_r, subkind, spin, accretion_opacity, time, salt,
      );
      if (d_sample.a > 0.001) {
        accum = accum + transmit * d_sample.rgb * d_sample.a;
        transmit = transmit * (1.0 - d_sample.a);
        if (transmit < 0.015) {
          break;
        }
      }
    }

    // Flared volumetric accretion disc scale-height corona via segment-integrated optical depth (ring-free)
    let rad_xz = length(p.xz);
    if (accretion_opacity > 0.02 && rad_xz > r_in && rad_xz < disk_r) {
      let h_disk = (0.022 + 0.062 * smoothstep(r_in, disk_r, rad_xz))
        * smoothstep(r_in * 0.94, r_in + 0.14, rad_xz)
        * smoothstep(disk_r, disk_r * 0.56, rad_xz);
      let y_lo = min(p.y, next_p.y);
      let y_hi = max(p.y, next_p.y);
      if (y_hi > -h_disk * 2.2 && y_lo < h_disk * 2.2) {
        let inv_h = 1.0 / max(h_disk, 0.01);
        let dy_seg = y_hi - y_lo;
        let z_mid = 0.5 * (y_lo + y_hi) * inv_h;
        let vert_flat = exp(-(z_mid * z_mid));
        let vert_avg = select(
          vert_flat,
          clamp(0.8862 * h_disk * (tanh(1.13 * y_hi * inv_h) - tanh(1.13 * y_lo * inv_h)) / max(dy_seg, 1e-4), 0.0, 1.0),
          dy_seg > 1e-4,
        );
        let p_mid = 0.5 * (p + next_p);
        let rad_mid = length(p_mid.xz);
        let theta_v = select(0.0, atan2(p_mid.z, p_mid.x), rad_mid > 1e-5);
        let v_ang = theta_v + 4.2 / sqrt(max(rad_mid, r_in)) - v_rot_phase;
        let v_p = vec3f(cos(v_ang) * (rad_mid * 0.44), p_mid.y * 2.4, sin(v_ang) * (rad_mid * 0.44));
        let v_turb = 0.42 + 0.58 * sample_lut(v_p * 1.65, salt + 9.4).b;
        let dt_v = accretion_doppler_tint(rad_mid, r_in, disk_r, p_mid.xz, next_v);
        let grav_v = sqrt(clamp(1.0 - r_s / max(rad_mid, r_s * 1.05), 0.06, 1.0));
        let slab_a = clamp(vert_avg * ds * v_turb * accretion_opacity * 1.45, 0.0, 0.35);
        accum = accum + transmit * dt_v.rgb * pow(dt_v.w, 2.4) * grav_v * slab_a * 0.68;
        transmit = transmit * (1.0 - slab_a * 0.42);
        if (transmit < 0.015) {
          break;
        }
      }
    }

    // Relativistic collimated polar jets along local ±Y with helical magnetic twist
    if (jet_strength > 0.02 && abs(p.y) > 0.24 && abs(p.y) < 3.4) {
      let jet_axis = abs(p.y);
      let cone_w = 0.045 + jet_axis * 0.065;
      let j_rho = length(p.xz);
      if (j_rho < cone_w * 3.5) {
        let env = exp(-(j_rho * j_rho) / (cone_w * cone_w)) * smoothstep(0.24, 0.55, jet_axis) * exp(-jet_axis * 0.68);
        let j_a = sample_lut(vec3f(p.xz * 2.4, p.y * 0.7 - sign(p.y) * ph_j.x * 0.85), salt + 41.2);
        let j_b = sample_lut(vec3f(p.xz * 2.4, p.y * 0.7 - sign(p.y) * ph_j.y * 0.85), salt + 41.9);
        let j_lut = mix(j_a, j_b, ph_j.z);
        let j_az = select(0.0, atan2(p.z, p.x), j_rho > 1e-5);
        let j_ang = j_az + jet_axis * 5.2 - sign(p.y) * jet_rot_phase;
        let helix = 0.55 + 0.45 * sin(j_ang * 2.0 + j_lut.r * 3.5);
        let hel = (0.45 + 0.85 * j_lut.b) * helix;
        let j_col = mix(phenom.color_a.rgb, vec3f(0.45, 0.78, 1.0), 0.72) * env * hel * jet_strength * 1.75;
        jet_accum = jet_accum + transmit * j_col * ds;
      }
    }

    p = next_p;
    v = next_v;
  }

  // Relativistic photon ring (Einstein sphere grazing `r_ph`) + soft gravitational lensing halo
  if (!captured) {
    let photon_ring = exp(-pow((min_r - r_ph) / 0.026, 2.0)) * 1.65;
    let secondary_halo = exp(-max(0.0, min_r - r_ph) * 4.8) * 0.24;
    let ring_col = mix(phenom.color_a.rgb, vec3f(1.0, 0.96, 0.90), 0.45);
    accum = accum + transmit * (ring_col * photon_ring + mix(phenom.color_a.rgb, phenom.color_b.rgb, 0.4) * secondary_halo) * clamp(accretion_opacity, 0.2, 1.5);
  }
  accum = accum + jet_accum;

  let final_rgb = hdr_phenom(accum);
  if (captured) {
    // Anti-aliased event horizon capture rim so silhouette transitions smoothly into the photon ring.
    let rim_aa = smoothstep(r_s * 0.94, r_ph, min_r);
    let edge_ring = phenom.color_a.rgb * rim_aa * 0.22 * clamp(accretion_opacity, 0.2, 1.5);
    return vec4f(hdr_phenom(accum + edge_ring), 1.0);
  }
  let alpha = clamp(max(1.0 - transmit, clamp(length(final_rgb) * 1.15, 0.0, 1.0)), 0.0, 1.0);
  return vec4f(final_rgb, alpha);
}

fn render_supernova(ro: vec3f, rd: vec3f, frag_xy: vec2f, opacity: f32) -> vec4f {
  if (opacity < 0.012) {
    return vec4f(0.0);
  }
  let hit = intersect_sphere(ro, rd, 2.05);
  if (hit.y < 0.0 || hit.x > hit.y) {
    return vec4f(0.0);
  }
  let t_start = max(0.0, hit.x);
  let t_end = hit.y;
  let cam_dist = length(ro);
  let steps = select(select(32, 22, cam_dist > 4.5), 14, cam_dist > 8.5 || opacity < 0.30);
  let dt = (t_end - t_start) / f32(steps);
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let jitter = 0.28 + 0.44 * phenom_hash21(frag_xy);
  let phase = clamp(phenom.params_a.z, 0.1, 0.95);
  let shell_r = 0.58 + phase * 0.56;
  let exterior_t = smoothstep(0.15, 2.35, cam_dist);
  let interior_density = mix(0.48, 1.0, exterior_t);

  let yaw = salt * 1.17;
  let cy = cos(yaw);
  let sy = sin(yaw);
  let aniso = vec3f(0.90, 1.18, 1.04);
  let ph_sn = dual_phase_phenom(time * 0.024);
  let sn_shimmer = sin(fract(time * 0.05) * 6.2831853) * 0.06;

  var accum = vec3f(0.0);
  var transmit = 1.0;

  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let near_fade = smoothstep(0.01, mix(0.06, 0.22, exterior_t), t);
    if (near_fade <= 0.002) {
      continue;
    }
    let p = ro + rd * t;
    let r = length(p);
    let p_rot = vec3f(p.x * cy - p.z * sy, p.y, p.x * sy + p.z * cy);
    let p_aniso = p_rot * aniso;

    let warp_a = sample_lut(p_rot * 0.72 + vec3f(ph_sn.x * 0.24, 0.0, -ph_sn.x * 0.20), salt);
    let warp_b = sample_lut(p_rot * 0.72 + vec3f(ph_sn.y * 0.24, 0.0, -ph_sn.y * 0.20), salt + 0.43);
    let warp_lut = mix(warp_a, warp_b, ph_sn.z);
    let p_w = p_rot + (warp_lut.rgb - vec3f(0.5)) * 0.58;
    let lut = sample_lut(p_w * 1.15, salt + 7.3);
    let lut_hi = sample_lut(p_w * 2.65 - vec3f(sn_shimmer), salt + 23.9);

    // Strong asymmetric shock-front buckling + angular rupture so remnant breaks into hollow Veil/Crab arcs.
    let blowout = max(0.0, p_rot.x) * 0.28 - max(0.0, -p_rot.y) * 0.16;
    let r_shock = length(p_aniso) + (warp_lut.r - 0.5) * 0.56 + (lut.b - 0.5) * 0.30 - blowout;
    let rupture = smoothstep(0.28, 0.72, warp_lut.g * 0.65 + lut.g * 0.35);
    let d_outer = (r_shock - shell_r) / 0.085;
    let d_inner = (r_shock - shell_r * 0.70) / 0.10;
    let outer_shock = exp(-(d_outer * d_outer)) * (0.20 + 0.80 * rupture);
    let inner_web = exp(-(d_inner * d_inner)) * 0.38 * rupture;
    let shell_env = outer_shock + inner_web;
    if (shell_env < 0.008) {
      continue;
    }

    let cavity_mask = smoothstep(shell_r * 0.44, shell_r * 0.68, r_shock);
    let sheet_a = 1.0 - abs(2.0 * lut.r - 1.0);
    let sheet_b = 1.0 - abs(2.0 * lut_hi.r - 1.0);
    let lace = pow(smoothstep(0.58, 0.94, sheet_a * 0.52 + lut_hi.b * 0.48), 2.8);
    let fine_strand = pow(smoothstep(0.68, 0.96, sheet_b * lut.b * 1.35), 2.4);
    let tendril = lace * 0.85 + fine_strand * 1.15;
    let knot = pow(smoothstep(0.76, 0.96, fine_strand), 1.8);
    let mist = smoothstep(0.56, 0.88, lut.g) * 0.025;
    let density = (outer_shock * (tendril + mist) + inner_web * tendril * 0.85)
      * cavity_mask * interior_density * near_fade * smoothstep(2.02, 1.48, r);

    if (density > 0.004) {
      let shock_t = clamp((r_shock - shell_r * 0.50) / max(0.30, shell_r * 0.60), 0.0, 1.0);
      let inner_o3 = mix(phenom.color_a.rgb, vec3f(0.12, 0.72, 0.98), 0.75);
      let outer_ha = mix(phenom.color_b.rgb, vec3f(1.0, 0.30, 0.08), 0.45);
      var col = mix(inner_o3, outer_ha, smoothstep(0.18, 0.86, shock_t));
      col = mix(col, vec3f(1.0, 0.88, 0.65), knot * 0.42);

      let a = 1.0 - exp(-density * dt * 1.05);
      accum = accum + transmit * col * a * (0.45 + 0.72 * tendril);
      transmit = transmit * exp(-density * dt * 0.48);
      if (transmit < 0.05) {
        break;
      }
    }
  }

  let t_core = max(0.0, -dot(ro, rd));
  let p_core = ro + rd * t_core;
  let impact = length(p_core);
  let pulsar_star = exp(-impact * impact * 620.0) * 1.85;
  let pwn_ripple = 0.84 + 0.16 * sin(impact * 42.0 - fract(time * 0.35) * 6.2831853);
  let pwn_halo = exp(-impact * 18.0) * 0.30 * pwn_ripple * smoothstep(0.35, 1.6, cam_dist);
  let pc_rot = rotate_tilt_x(p_core, 0.45 + 0.35 * sin(salt));
  let jet_w = 0.018 + abs(pc_rot.y) * 0.08;
  let pwn_jet = exp(-dot(pc_rot.xz, pc_rot.xz) / (jet_w * jet_w))
    * smoothstep(0.03, 0.14, abs(pc_rot.y))
    * exp(-abs(pc_rot.y) * 4.5) * 0.45 * smoothstep(0.40, 1.8, cam_dist);
  let pwn_col = mix(phenom.color_a.rgb, vec3f(0.55, 0.86, 1.0), 0.60);
  accum = accum + (vec3f(1.0, 0.98, 0.95) * pulsar_star + pwn_col * (pwn_halo + pwn_jet)) * transmit;
  let alpha = min(clamp(1.0 - transmit + pulsar_star * 0.45 + pwn_halo * 0.65, 0.0, 1.0), mix(0.72, 1.0, exterior_t));
  return vec4f(hdr_phenom(accum), alpha);
}

fn render_rogue_star(ro: vec3f, rd: vec3f) -> vec4f {
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let lum = clamp(phenom.params_a.z, 0.5, 1.8);

  let hit = intersect_sphere(ro, rd, 0.38);
  let impact = length(ro - rd * dot(ro, rd));
  let dir_plane = ro - rd * dot(ro, rd);
  let dir3 = normalize(dir_plane + vec3f(1e-5));
  let t_flow = time * 0.025;
  let plume = sample_lut(dir3 * (0.45 + impact * 1.45) - dir3 * t_flow, salt + 3.7);
  let corona = exp(-max(0.0, impact - 0.37) * 5.4) * (0.42 + 0.16 * plume.b) * clamp(lum, 0.55, 1.25);

  // Delicate 4-point optical diffraction spikes
  let right_dot = abs(dot(dir_plane, phenom.camera_right_kind.xyz));
  let up_dot = abs(dot(dir_plane, phenom.camera_up_subkind.xyz));
  let spike = (
    exp(-right_dot * 78.0) * exp(-up_dot * 2.4) +
    exp(-up_dot * 78.0) * exp(-right_dot * 2.4)
  ) * 0.26;

  let halo_col = hdr_phenom(phenom.color_a.rgb * (corona + spike)) * 0.85;
  let halo_a = clamp((corona + spike) * 0.82, 0.0, 0.92);

  if (hit.x > 0.0 && hit.x <= hit.y) {
    let p = ro + rd * hit.x;
    let n = normalize(p);
    let mu = max(0.0, dot(n, -rd));
    let boil = vec3f(0.0, time * 0.014, time * 0.009);
    let gran_cell = sample_lut(n * 1.65 + boil, salt).g;
    let super_gran = sample_lut(n * 0.65 - boil * 0.5, salt + 5.1).r;
    let micro_boil = sample_lut(n * 3.4 + boil * 1.3, salt + 13.7).a;
    let granules = clamp(gran_cell * 0.54 + micro_boil * 0.28 + super_gran * 0.18, 0.0, 1.0);

    // Subtle active-belt magnetic starspots & bright faculae
    let active_belt = exp(-pow((abs(n.y) - 0.25) / 0.19, 2.0));
    let spot_field = sample_lut(n * 0.72, salt + 21.3).r * (0.50 + 0.50 * active_belt);
    let umbra = smoothstep(0.75, 0.80, spot_field);
    let penumbra = smoothstep(0.70, 0.76, spot_field) * (1.0 - umbra);
    let faculae = smoothstep(0.62, 0.70, spot_field) * (1.0 - penumbra) * (1.0 - umbra);

    // Quadratic Eddington limb darkening + rich spectral core-to-limb tint in linear HDR.
    let one_minus_mu = 1.0 - mu;
    let limb_dark = 1.0 - 0.52 * one_minus_mu - 0.22 * one_minus_mu * one_minus_mu;
    let intensity = limb_dark * (0.58 + 0.64 * smoothstep(0.24, 0.84, granules))
      * (1.0 - 0.78 * umbra - 0.42 * penumbra) + 0.22 * faculae * (1.0 - mu * 0.4);

    let star_tint = pow(max(phenom.color_a.rgb, vec3f(0.0)), vec3f(1.85));
    let is_hot = clamp((phenom.color_a.b - phenom.color_a.r) * 3.0 + 0.4, 0.0, 1.0);
    let core_tint = mix(star_tint * vec3f(1.06, 1.02, 0.94), mix(star_tint, vec3f(0.96, 0.98, 1.0), 0.58), is_hot);
    let limb_tint = star_tint * mix(vec3f(1.05, 0.54, 0.20), vec3f(0.60, 0.78, 1.12), is_hot);
    var col = mix(limb_tint, core_tint, smoothstep(0.03, 0.65, mu)) * intensity * (1.72 + 0.22 * lum);
    col = mix(col, limb_tint * 0.16, umbra * 0.88);

    let surface = hdr_phenom(col * 0.95);
    let disc_aa = smoothstep(0.38, 0.365, impact);
    let blended_rgb = mix(halo_col, surface, disc_aa);
    let blended_a = mix(halo_a, 1.0, disc_aa);
    return vec4f(blended_rgb, blended_a);
  }

  return vec4f(halo_col, halo_a);
}

fn render_rogue_planet(ro: vec3f, rd: vec3f) -> vec4f {
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let ring_opacity = phenom.params_a.z;
  let ring_tilt = phenom.params_a.w;
  let axial_tilt = phenom.params_b.x;
  let thermal = phenom.params_b.y;

  let sphere_hit = intersect_sphere(ro, rd, 0.72);
  let has_planet = sphere_hit.x > 0.0 && sphere_hit.x <= sphere_hit.y;

  var ring_col = vec3f(0.0);
  var ring_alpha = 0.0;
  var ring_t = -1.0;
  if (ring_opacity > 0.05) {
    let ro_r = rotate_tilt_x(ro, ring_tilt);
    let rd_r = normalize(rotate_tilt_x(rd, ring_tilt));
    if (abs(rd_r.y) > 1e-4) {
      let tp = -ro_r.y / rd_r.y;
      if (tp > 0.0) {
        let rp = ro_r + rd_r * tp;
        let rad = length(rp.xz);
        if (rad > 0.96 && rad < 1.52) {
          let band = 0.55 + 0.45 * sin(rad * 46.0 + fbm(rp.xz * 6.0, salt) * 2.5);
          let env = smoothstep(0.96, 1.06, rad) * smoothstep(1.52, 1.38, rad);
          let shadow = smoothstep(0.55, 0.95, length(rp.xz - normalize(vec2f(0.6, 0.5)) * min(0.0, dot(rp.xz, normalize(vec2f(0.6, 0.5))))));
          ring_col = mix(phenom.color_a.rgb, phenom.color_b.rgb, band) * (0.45 + 0.55 * shadow);
          ring_alpha = env * ring_opacity * (0.45 + 0.55 * band);
          ring_t = tp;
        }
      }
    }
  }

  var planet_col = vec3f(0.0);
  var planet_alpha = 0.0;
  if (has_planet) {
    let p = ro + rd * sphere_hit.x;
    let n = normalize(p);
    let n_rot = rotate_tilt_x(n, axial_tilt);
    let spin_lon = atan2(n_rot.z, n_rot.x) + time * 0.04;
    let q = vec3f(cos(spin_lon) * length(n_rot.xz), n_rot.y, sin(spin_lon) * length(n_rot.xz));
    let q_band = vec3f(q.x * 0.55, q.y * 2.6, q.z * 0.55);
    let lut1 = sample_lut(q_band * 1.4, salt);
    let lut2 = sample_lut(q_band * 3.4 + vec3f(lut1.r - 0.5, (lut1.g - 0.5) * 0.3, lut1.b - 0.5) * 0.28, salt + 17.3);
    let lat_warp = n_rot.y + (lut1.r - 0.5) * 0.055 + (lut2.g - 0.5) * 0.022;
    let primary_bands = 0.5 + 0.5 * sin(lat_warp * 15.0 + 0.8 * cos(lat_warp * 7.0));
    let fine_shear = 0.5 + 0.5 * sin(lat_warp * 34.0 + (lut2.a - 0.5) * 1.8);
    let bands = clamp(primary_bands * 0.72 + fine_shear * 0.18 + lut2.b * 0.10, 0.0, 1.0);
    let albedo = pow(max(mix(phenom.color_a.rgb, phenom.color_b.rgb, bands), vec3f(0.0)), vec3f(1.85));

    // Crisp interstellar starlight terminator + atmospheric Fresnel rim + night-side deep thermal glow.
    let starlight_dir = normalize(vec3f(0.68, 0.36, 0.64));
    let raw_ndl = dot(n, starlight_dir);
    let ndotl = smoothstep(-0.08, 0.88, raw_ndl);
    let ambient = 0.022;
    let mu = clamp(dot(n, -rd), 0.0, 1.0);
    let fresnel = pow(1.0 - mu, 4.2);
    let night_mask = smoothstep(0.18, -0.18, raw_ndl);
    let rift = pow(smoothstep(0.74, 0.93, lut2.b), 2.5) * thermal * night_mask;
    let rim_col = pow(max(mix(phenom.color_b.rgb, vec3f(0.48, 0.72, 1.0), 0.58), vec3f(0.0)), vec3f(1.85));
    let rift_col = pow(max(phenom.color_c.rgb, vec3f(0.0)), vec3f(1.65));

    planet_col = albedo * (ambient + ndotl * 0.92) + rim_col * fresnel * (0.10 + 0.28 * ndotl) + rift_col * rift * 0.55;
    planet_alpha = 1.0;
  }

  if (ring_alpha > 0.0 && (!has_planet || (ring_t > 0.0 && ring_t < sphere_hit.x))) {
    let behind = planet_col * planet_alpha * (1.0 - ring_alpha);
    return vec4f(pow(max(ring_col, vec3f(0.0)), vec3f(1.85)) * ring_alpha + behind, max(ring_alpha, planet_alpha));
  }
  if (has_planet) {
    return vec4f(planet_col, 1.0);
  }
  return vec4f(pow(max(ring_col, vec3f(0.0)), vec3f(1.85)) * ring_alpha, ring_alpha);
}

fn mega_host_star(p: vec3f, rd: vec3f, star_core_col: vec3f, salt: f32, time: f32) -> vec3f {
  let n = normalize(p);
  let mu = max(0.0, dot(n, -rd));
  let gran = sample_lut(n * 1.85 + vec3f(0.0, time * 0.014, 0.0), salt).g;
  let limb = 0.34 + 0.66 * pow(mu, 0.55);
  return star_core_col * (0.76 + 0.44 * gran) * limb * 1.85;
}

fn mega_pbr_metal(
  n: vec3f,
  rd: vec3f,
  base_metal: vec3f,
  glow: vec3f,
  seam: f32,
  emissive_boost: f32,
) -> vec3f {
  let key_dir = normalize(vec3f(0.58, 0.68, 0.45));
  let fill_dir = normalize(vec3f(-0.55, -0.25, 0.80));
  let view_dir = -rd;
  let ndl_key = max(0.0, dot(n, key_dir));
  let ndl_fill = max(0.0, dot(n, fill_dir));
  let hv = key_dir + view_dir;
  let half_v = select(vec3f(0.0, 1.0, 0.0), normalize(hv), dot(hv, hv) > 1e-6);
  let spec = pow(max(0.0, dot(n, half_v)), 52.0);
  let mu = clamp(dot(n, view_dir), 0.0, 1.0);
  let fresnel = pow(1.0 - mu, 3.2);
  let lit = base_metal * (0.14 + 0.86 * ndl_key + 0.24 * ndl_fill)
    + mix(base_metal, vec3f(0.95, 0.98, 1.0), 0.55) * (spec * 0.78 + fresnel * 0.42);
  return lit + glow * (seam * emissive_boost);
}

fn derelict_sdf(p: vec3f) -> f32 {
  let r = length(p.xz);
  let ang = select(0.0, atan2(p.z, p.x), r > 1e-5);

  // Outer fractured orbital ring (r = 0.94, 2 asymmetric structural breaks keeping ~75% intact)
  let d_outer_box = max(abs(r - 0.94) - 0.115, abs(p.y) - 0.055);
  let d_gap_a = (0.28 - abs(atan2(sin(ang - 0.9), cos(ang - 0.9)))) * r;
  let d_gap_b = (0.36 - abs(atan2(sin(ang + 1.7), cos(ang + 1.7)))) * r;
  let d_outer = max(d_outer_box, max(d_gap_a, d_gap_b));

  // Inner concentric collector ring (r = 0.56, 1 fracture break)
  let d_inner_box = max(abs(r - 0.56) - 0.068, abs(p.y) - 0.042);
  let d_gap_in = (0.42 - abs(atan2(sin(ang + 0.5), cos(ang + 0.5)))) * r;
  let d_inner = max(d_inner_box, d_gap_in);

  // 6 radial girder spokes connecting hub to outer ring (with 1 broken spoke)
  let sector = 1.04719755;
  let a_fold = ang - sector * round(ang / sector);
  let d_spoke_ang = abs(a_fold) * r - 0.036;
  let d_spoke_rad = max(0.24 - r, r - 0.92);
  let d_spoke_y = abs(p.y) - 0.030;
  let broken_spoke = (0.45 - abs(atan2(sin(ang - 1.047), cos(ang - 1.047)))) * r;
  let d_spokes = max(max(d_spoke_ang, d_spoke_rad), max(d_spoke_y, broken_spoke));

  // Central fractured power core + equatorial collar
  let d_hub = min(length(p) - 0.24, max(abs(r - 0.26) - 0.04, abs(p.y) - 0.065));

  return min(min(d_outer, d_inner), min(d_spokes, d_hub));
}

fn derelict_normal(p: vec3f) -> vec3f {
  let e = 0.004;
  let k0 = vec3f(1.0, -1.0, -1.0);
  let k1 = vec3f(-1.0, -1.0, 1.0);
  let k2 = vec3f(-1.0, 1.0, -1.0);
  let k3 = vec3f(1.0, 1.0, 1.0);
  let g =
    k0 * derelict_sdf(p + k0 * e) +
    k1 * derelict_sdf(p + k1 * e) +
    k2 * derelict_sdf(p + k2 * e) +
    k3 * derelict_sdf(p + k3 * e);
  return select(vec3f(0.0, 1.0, 0.0), normalize(g), dot(g, g) > 1e-10);
}

fn render_megastructure(ro: vec3f, rd: vec3f) -> vec4f {
  let subkind = i32(round(phenom.camera_up_subkind.w));
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let raw_metal = pow(max(phenom.color_a.rgb, vec3f(0.0)), vec3f(1.85));
  let metal = mix(raw_metal, vec3f(0.32, 0.37, 0.44), 0.36);
  let glow = pow(max(phenom.color_b.rgb, vec3f(0.0)), vec3f(1.65));
  let star_core_col = pow(max(phenom.color_c.rgb, vec3f(0.0)), vec3f(1.65));

  // Host star for Dyson / Ringworld variants (0, 1, 2)
  let star_hit = intersect_sphere(ro, rd, 0.24);
  let impact = length(ro - rd * dot(ro, rd));
  let star_glow = exp(-max(0.0, impact - 0.22) * 5.2) * 0.68;

  if (subkind == 1) {
    // Dyson Sphere with anti-aliased bevel cutaway revealing warm-lit inner shell & central star
    let shell_hit = intersect_sphere(ro, rd, 0.88);
    var star_rgb = star_core_col * star_glow;
    var star_a = clamp(star_glow, 0.0, 1.0);
    if (star_hit.x > 0.0 && star_hit.x <= star_hit.y) {
      star_rgb = mega_host_star(ro + rd * star_hit.x, rd, star_core_col, salt, time);
      star_a = 1.0;
    }

    // Inner shell backing seen through cutaway
    var back_rgb = star_rgb;
    var back_a = star_a;
    if (shell_hit.y > 0.0 && (star_hit.x < 0.0 || shell_hit.y < star_hit.x)) {
      let pb = ro + rd * shell_hit.y;
      let nb = -normalize(pb);
      let lat_b = abs(sin(nb.y * 16.0));
      let lon_b = abs(sin(atan2(nb.z, nb.x) * 12.0));
      let seam_b = smoothstep(0.92, 0.99, max(lat_b, lon_b));
      let inner_col = metal * 0.22 + star_core_col * 0.28 + glow * seam_b * 1.15;
      back_rgb = inner_col + star_rgb * 0.35;
      back_a = 1.0;
    }

    if (shell_hit.x > 0.0 && shell_hit.x <= shell_hit.y) {
      let p = ro + rd * shell_hit.x;
      let cut_in = min(p.z - 0.30, p.y + 0.24);
      let shell_mask = smoothstep(0.015, -0.015, cut_in);
      if (shell_mask > 0.002) {
        let n = normalize(p);
        let lat = abs(sin(n.y * 16.0));
        let lon = abs(sin(atan2(n.z, n.x) * 12.0));
        let seam = smoothstep(0.92, 0.99, max(lat, lon));
        let cut_bevel = smoothstep(0.035, 0.0, abs(cut_in));
        let front_col = mega_pbr_metal(n, rd, metal, glow, seam + cut_bevel * 0.85, 1.45);
        return vec4f(mix(back_rgb, front_col, shell_mask), mix(back_a, 1.0, shell_mask));
      }
    }
    return vec4f(back_rgb, back_a);
  }

  if (subkind == 2) {
    // Niven Ringworld tilted around host star with 3D cylindrical band height & inner biosphere
    let ro_t = rotate_tilt_x(ro, -0.44);
    let rd_t = normalize(rotate_tilt_x(rd, -0.44));
    let ring_r = 0.96;
    let ring_hh = 0.095;
    let a = dot(rd_t.xz, rd_t.xz);
    let b = dot(ro_t.xz, rd_t.xz);
    let c = dot(ro_t.xz, ro_t.xz) - ring_r * ring_r;
    let disc = b * b - a * c;

    var t_cyl = 1e9;
    var hit_front = false;
    var cyl_p = vec3f(0.0);
    var cyl_inner = false;
    if (disc >= 0.0 && a > 1e-6) {
      let sq = sqrt(disc);
      let t0 = (-b - sq) / a;
      let t1 = (-b + sq) / a;
      if (t0 > 0.0) {
        let p0 = ro_t + rd_t * t0;
        if (abs(p0.y) < ring_hh) {
          t_cyl = t0;
          cyl_p = p0;
          hit_front = true;
          cyl_inner = dot(normalize(vec3f(p0.x, 0.0, p0.z)), rd_t) > 0.0;
        }
      }
      if (!hit_front && t1 > 0.0) {
        let p1 = ro_t + rd_t * t1;
        if (abs(p1.y) < ring_hh) {
          t_cyl = t1;
          cyl_p = p1;
          hit_front = true;
          cyl_inner = true;
        }
      }
    }

    var star_rgb = star_core_col * star_glow;
    var star_a = clamp(star_glow, 0.0, 1.0);
    let has_star = star_hit.x > 0.0 && star_hit.x <= star_hit.y;
    if (has_star) {
      star_rgb = mega_host_star(ro + rd * star_hit.x, rd, star_core_col, salt, time);
      star_a = 1.0;
    }

    if (hit_front && (!has_star || t_cyl < star_hit.x)) {
      let theta = atan2(cyl_p.z, cyl_p.x) + time * 0.08;
      let radial_n = normalize(vec3f(cyl_p.x, 0.0, cyl_p.z));
      let n = select(radial_n, -radial_n, cyl_inner);
      let rim_wall = smoothstep(0.068, 0.095, abs(cyl_p.y));
      let seg = smoothstep(0.84, 0.98, abs(sin(theta * 14.0)));
      var col = vec3f(0.0);
      if (cyl_inner) {
        let bio = mix(vec3f(0.14, 0.36, 0.56), vec3f(0.28, 0.52, 0.24), smoothstep(-0.04, 0.04, sin(theta * 6.0 + cyl_p.y * 22.0)));
        col = mix(bio * 0.85, metal * 0.9, rim_wall) + glow * seg * 0.95;
      } else {
        col = mega_pbr_metal(n, rd_t, metal, glow, seg + rim_wall * 0.5, 1.1);
      }
      return vec4f(col + star_core_col * star_glow * 0.2, 1.0);
    }
    return vec4f(star_rgb, star_a);
  }

  if (subkind == 3) {
    // Wormhole / Warp Gate: sunlit 3D metallic torus + 4 pylons + shimmering HDR vortex portal
    let ro_t = rotate_tilt_x(ro, -0.35);
    let rd_t = normalize(rotate_tilt_x(rd, -0.35));
    var portal_col = vec3f(0.0);
    var portal_a = 0.0;
    if (abs(rd_t.z) > 1e-4) {
      let tp = -ro_t.z / rd_t.z;
      if (tp > 0.0) {
        let p = ro_t + rd_t * tp;
        let r = length(p.xy);
        let angle = atan2(p.y, p.x);
        let swirl = fbm(p.xy * 4.5 + vec2f(cos(angle - time * 0.6), sin(angle - time * 0.6)), salt);
        let portal = smoothstep(0.82, 0.62, r) * (0.45 + 0.78 * swirl);
        let d_ring = (r - 0.85) / 0.065;
        let ring = exp(-(d_ring * d_ring));
        let pylon = pow(abs(cos(angle * 2.0)), 14.0) * smoothstep(0.66, 0.84, r) * smoothstep(1.10, 0.88, r);
        let frame_mask = clamp(ring + pylon, 0.0, 1.0);
        let norm_est = normalize(vec3f(p.xy * 0.35, 0.92));
        portal_col = mega_pbr_metal(norm_est, rd_t, metal, glow, ring * 0.8 + pylon * 0.6, 1.15) * frame_mask
          + mix(glow, vec3f(0.45, 0.85, 1.0), 0.45) * portal * 1.45;
        portal_a = clamp(frame_mask + portal, 0.0, 1.0);
      }
    }
    return vec4f(portal_col, portal_a);
  }

  if (subkind == 4) {
    // Derelict Array: 3D raymarched fractured concentric ring superstructure + radial girders + core
    let ro_t = rotate_tilt_x(ro, -0.46);
    let rd_t = normalize(rotate_tilt_x(rd, -0.46));
    let sph = intersect_sphere(ro_t, rd_t, 1.32);
    let core_glow = exp(-impact * 7.5) * 0.38;

    if (sph.y > 0.0 && sph.x <= sph.y) {
      var t = max(0.0, sph.x);
      let t_max = sph.y;
      for (var step = 0; step < 44; step = step + 1) {
        let p = ro_t + rd_t * t;
        let d = derelict_sdf(p);
        if (d < 0.0025) {
          let n = derelict_normal(p);
          let r = length(p.xz);
          let ang = atan2(p.z, p.x);
          let panel = smoothstep(0.92, 0.995, max(abs(sin(r * 44.0)), abs(sin(ang * 20.0))));
          let plate_var = 0.86 + 0.14 * sin(floor(r * 14.0) * 1.7 + floor((ang + 3.14159265) * 6.36619772) * 2.3);
          let hull_metal = metal * plate_var * (1.0 - 0.52 * panel);
          let deck_face = smoothstep(0.55, 0.90, abs(n.y));
          let d_co = (r - 0.94) / 0.006;
          let d_ci = (r - 0.56) / 0.005;
          let d_be = (r - 0.94) / 0.018;
          let conduit_r = (exp(-(d_co * d_co)) * 0.55 + exp(-(d_ci * d_ci)) * 0.45) * deck_face;
          let beacon = pow(max(0.0, sin(ang * 6.0)), 64.0) * (0.55 + 0.45 * sin(time * 3.0))
            * exp(-(d_be * d_be)) * deck_face;
          let hub_core = smoothstep(0.27, 0.20, length(p)) * smoothstep(0.015, 0.0, abs(p.y));
          let seam = conduit_r * 0.75 + beacon * 2.8 + hub_core * 1.65;
          let shade = mega_pbr_metal(n, rd_t, hull_metal, glow, seam, 1.35);
          return vec4f(shade + glow * core_glow * 0.35, 1.0);
        }
        t = t + max(d * 0.72, 0.008);
        if (t > t_max) {
          break;
        }
      }
    }
    return vec4f(glow * core_glow, clamp(core_glow * 1.4, 0.0, 1.0));
  }

  // Default subkind 0: Dyson Swarm (limb-darkened granulated host star + depth-sorted sunlit collector belts)
  var front_col = vec3f(0.0);
  var front_a = 0.0;
  var back_col = vec3f(0.0);
  var back_a = 0.0;
  let has_star = star_hit.x > 0.0 && star_hit.x <= star_hit.y;
  let t_star = select(1e9, star_hit.x, has_star);

  for (var band = 0; band < 3; band = band + 1) {
    let tilt = -0.35 - f32(band) * 0.52;
    let ro_t = rotate_tilt_x(ro, tilt);
    let rd_t = normalize(rotate_tilt_x(rd, tilt));
    if (abs(rd_t.y) > 1e-4) {
      let tp = -ro_t.y / rd_t.y;
      if (tp > 0.0) {
        let p = ro_t + rd_t * tp;
        let r = length(p.xz);
        let shell_r = 0.55 + f32(band) * 0.22;
        let d_sw = (r - shell_r) / 0.042;
        let ring_hit = exp(-(d_sw * d_sw));
        let angle = atan2(p.z, p.x) + time * (0.18 - f32(band) * 0.05);
        let panel_w = smoothstep(0.42, 0.88, sin(angle * 16.0)) * ring_hit;
        let beacon_w = pow(max(0.0, sin(angle * 16.0)), 14.0) * ring_hit;
        let norm_b = rotate_tilt_x(vec3f(0.0, 1.0, 0.0), -tilt);
        let node_col = mega_pbr_metal(norm_b, rd, metal, glow, beacon_w * 0.85, 1.4);
        if (tp < t_star) {
          front_col = front_col + node_col * panel_w;
          front_a = max(front_a, panel_w * 0.92);
        } else {
          back_col = back_col + node_col * panel_w;
          back_a = max(back_a, panel_w * 0.92);
        }
      }
    }
  }

  var star_rgb = star_core_col * star_glow;
  var star_a = clamp(star_glow, 0.0, 1.0);
  if (has_star) {
    star_rgb = mega_host_star(ro + rd * star_hit.x, rd, star_core_col, salt, time);
    star_a = 1.0;
  }

  let behind_star = mix(back_col, star_rgb, star_a) + back_col * (1.0 - star_a) * 0.35;
  let total_rgb = mix(behind_star, front_col, front_a) + front_col * 0.25;
  let total_a = clamp(max(front_a, max(star_a, back_a)), 0.0, 1.0);
  return vec4f(total_rgb, total_a);
}

@fragment
fn fs_phenomenon(in: PhenomOut) -> @location(0) vec4f {
  let r = phenom.camera_pos_radius.w;
  let ro = phenom.camera_pos_radius.xyz / max(r, 1e-6);
  // `in.world_pos` is already relative to the camera, so it is the ray direction vector.
  let rd = normalize(in.world_pos);
  let kind = i32(round(phenom.camera_right_kind.w));
  let opacity = clamp(phenom.params_b.w, 0.0, 1.0);
  if (opacity <= 0.001) {
    return vec4f(0.0);
  }

  var out_col = vec4f(0.0);
  if (kind == 0) {
    out_col = render_nebula(ro, rd, in.position.xy, opacity);
  } else if (kind == 1) {
    out_col = render_black_hole(ro, rd);
  } else if (kind == 2) {
    out_col = render_supernova(ro, rd, in.position.xy, opacity);
  } else if (kind == 3) {
    out_col = render_rogue_star(ro, rd);
  } else if (kind == 5) {
    out_col = render_rogue_planet(ro, rd);
  } else {
    out_col = render_megastructure(ro, rd);
  }
  return out_col * opacity;
}

// Half-res HDR radiative-transfer output: (premultiplied emission.rgb, transmittance.a).
@fragment
fn fs_phenomenon_vol(in: PhenomOut) -> @location(0) vec4f {
  let r = phenom.camera_pos_radius.w;
  let ro = phenom.camera_pos_radius.xyz / max(r, 1e-6);
  let rd = normalize(in.world_pos);
  let kind = i32(round(phenom.camera_right_kind.w));
  let opacity = clamp(phenom.params_b.w, 0.0, 1.0);
  if (opacity <= 0.001) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  var out_col = vec4f(0.0);
  if (kind == 0) {
    out_col = render_nebula(ro, rd, in.position.xy, opacity);
  } else if (kind == 2) {
    out_col = render_supernova(ro, rd, in.position.xy, opacity);
  } else {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let a_full = clamp(out_col.a, 0.0, 0.9999);
  let t_full = 1.0 - a_full;
  let t_s = pow(max(t_full, 1e-4), opacity);
  let k = select(opacity, (1.0 - t_s) / max(a_full, 1e-5), a_full > 0.0005);
  return vec4f(max(out_col.rgb * k, vec3f(0.0)), t_s);
}
