// The star system: high-fidelity planets/moons/dwarfs/asteroids/comets, Rayleigh+Mie
// atmospheric shells, micro-structured planetary rings, convective host star photosphere &
// coronal streamers, 3D Keplerian orbit lines, faceted belt rocks, and filamented comet tails.
//
// Coordinates arrive **camera-relative** in display units (1 unit = the outermost major planet orbit).
// The CPU has already subtracted the camera in double precision (ADR-0008).
// Depth is reverse-Z: 1 at the near plane, 0 at infinity, compared with `greater`.

struct Scene {
  view_proj: mat4x4f,
  // xyz: camera-relative star centre; w: the star's drawn radius (the glare quad).
  star_center: vec4f,
  // rgb: the star's linear colour; w: the radius of the opaque core.
  star_color: vec4f,
  // The billboard basis, so the star quad and belt particles always face the camera.
  camera_right: vec4f,
  camera_up: vec4f,
  // x: seconds, y: body count, z: near plane, w: aspect.
  frame_meta: vec4f,
  // x: shared crossfade `lod`, y: focal pixels, z: star minimum px, w: galaxy handoff lod.
  lod_meta: vec4f,
  // x: starTemperatureK, y: wallSpinTime, z: starSeed, w: reserved.
  star_info: vec4f,
  // xyz: camera forward unit vector, w: reserved.
  camera_forward: vec4f,
};

@group(0) @binding(0) var<uniform> scene: Scene;
@group(1) @binding(0) var noise_lut: texture_3d<f32>;
@group(1) @binding(1) var noise_sampler: sampler;

struct AtmoArchetypeParams {
  rayleigh: vec4f,
  mie: vec4f,
  absorption: vec4f,
  extra: vec4f,
};

struct AtmoArchetypeTable {
  entries: array<AtmoArchetypeParams, 8>,
};

@group(2) @binding(0) var atmo_trans_lut: texture_2d_array<f32>;
@group(2) @binding(1) var atmo_ms_lut: texture_2d_array<f32>;
@group(2) @binding(2) var atmo_lut_sampler: sampler;
@group(2) @binding(3) var<uniform> atmo_table: AtmoArchetypeTable;

@group(3) @binding(0) var planet_albedo_cube: texture_cube_array<f32>;
@group(3) @binding(1) var planet_normal_cube: texture_cube_array<f32>;
@group(3) @binding(2) var planet_cube_sampler: sampler;

const ATMO_R_BOTTOM_KM: f32 = 6360.0;
const ATMO_R_TOP_KM: f32 = 6460.0;
const ATMO_HEIGHT_KM: f32 = 100.0;
const ATMO_PI: f32 = 3.14159265359;

fn planck_blackbody_rgb(temp_k: f32) -> vec3f {
  let t = clamp(temp_k, 1200.0, 50000.0);
  let c = vec3f(23395.0, 26644.0, 31621.0);
  let ref_val = exp(c / 6500.0) - vec3f(1.0);
  let cur_val = exp(c / t) - vec3f(1.0);
  let raw = ref_val / max(cur_val, vec3f(1e-5));
  let peak = max(raw.r, max(raw.g, max(raw.b, 1e-6)));
  return raw / peak;
}

fn profile_to_atmo_layer(profile: i32) -> i32 {
  if (profile == 1) { return 1; }
  if (profile == 3) { return 2; }
  if (profile == 4 || profile == 5) { return 3; }
  if (profile == 6) { return 4; }
  if (profile == 7) { return 5; }
  if (profile == 11) { return 6; }
  if (profile == 9 || profile == 12) { return 7; }
  return 0;
}

fn eval_atmo_density(h_km: f32, p: AtmoArchetypeParams) -> vec3f {
  let h = max(h_km, 0.0);
  return vec3f(
    exp(-h / max(p.rayleigh.w, 0.1)),
    exp(-h / max(p.mie.w, 0.1)),
    max(0.0, 1.0 - abs(h - p.extra.x) / max(p.extra.y, 0.1)),
  );
}

fn sample_atmo_trans(r_km: f32, mu_s: f32, layer: i32) -> vec3f {
  let r_c = clamp(r_km, ATMO_R_BOTTOM_KM, ATMO_R_TOP_KM);
  let h_max = sqrt(max(ATMO_R_TOP_KM * ATMO_R_TOP_KM - ATMO_R_BOTTOM_KM * ATMO_R_BOTTOM_KM, 0.0));
  let rho = sqrt(max(r_c * r_c - ATMO_R_BOTTOM_KM * ATMO_R_BOTTOM_KM, 0.0));
  let disc = max(0.0, r_c * r_c * (clamp(mu_s, -1.0, 1.0) * clamp(mu_s, -1.0, 1.0) - 1.0) + ATMO_R_TOP_KM * ATMO_R_TOP_KM);
  let d = max(0.0, -r_c * clamp(mu_s, -1.0, 1.0) + sqrt(disc));
  let d_min = ATMO_R_TOP_KM - r_c;
  let d_max = rho + h_max;
  let x_mu = clamp((d - d_min) / max(d_max - d_min, 1e-6), 0.0, 1.0);
  let x_r = clamp(rho / max(h_max, 1e-6), 0.0, 1.0);
  let uv = vec2f((0.5 + x_mu * 255.0) / 256.0, (0.5 + x_r * 63.0) / 64.0);
  return textureSampleLevel(atmo_trans_lut, atmo_lut_sampler, uv, layer, 0.0).rgb;
}

fn sample_atmo_ms(r_km: f32, mu_s: f32, layer: i32) -> vec3f {
  let u = clamp(mu_s * 0.5 + 0.5, 0.0, 1.0);
  let v = clamp((r_km - ATMO_R_BOTTOM_KM) / ATMO_HEIGHT_KM, 0.0, 1.0);
  let uv = vec2f((0.5 + u * 31.0) / 32.0, (0.5 + v * 31.0) / 32.0);
  return textureSampleLevel(atmo_ms_lut, atmo_lut_sampler, uv, layer, 0.0).rgb;
}

fn sample_lut(p: vec3f) -> vec4f {
  return textureSampleLevel(noise_lut, noise_sampler, fract(p), 0.0);
}

fn lut_fbm(p: vec3f, seed: f32) -> f32 {
  let s = vec3f(seed * 0.37, seed * 0.71, seed * 0.53);
  let a = sample_lut(p * 0.14 + s).r;
  let b = sample_lut(p * 0.31 + s * 1.7 + vec3f(0.23, 0.41, 0.17)).r;
  return a * 0.65 + b * 0.35;
}

// --- coordinate transforms ----------------------------------------------------------------

fn apply_body_transform(v: vec3f, spin: f32, tilt: f32) -> vec3f {
  let cs = cos(spin);
  let ss = sin(spin);
  let spun = vec3f(cs * v.x + ss * v.z, v.y, -ss * v.x + cs * v.z);
  let ct = cos(tilt);
  let st = sin(tilt);
  return vec3f(spun.x, ct * spun.y - st * spun.z, st * spun.y + ct * spun.z);
}

// Inverse of the surface rotation (spin about y, then tilt about x).
fn to_local(v: vec3f, spin: f32, tilt: f32) -> vec3f {
  let ct = cos(-tilt);
  let st = sin(-tilt);
  let untilted = vec3f(v.x, ct * v.y - st * v.z, st * v.y + ct * v.z);
  let cs = cos(-spin);
  let ss = sin(-spin);
  return vec3f(cs * untilted.x + ss * untilted.z, untilted.y, -ss * untilted.x + cs * untilted.z);
}

// --- ring density shared by rings & planet ring-shadows -----------------------------------

fn saturn_ring_density(u: f32, seed: f32) -> f32 {
  if (u <= 0.0 || u >= 1.0) {
    return 0.0;
  }
  let lut = sample_lut(vec3f(u * 3.8 + seed, u * 9.5, seed * 2.1));
  let resonance = 0.84 + 0.16 * sin(u * 210.0) * cos(u * 67.0) + 0.14 * (lut.a - 0.5);
  if (u < 0.055) {
    // D ring whisper
    return smoothstep(0.0, 0.02, u) * (1.0 - smoothstep(0.04, 0.055, u)) * 0.08;
  }
  if (u < 0.22) {
    // C (Crepe) ring with Maxwell & Colombo gaps
    let c_edge = smoothstep(0.05, 0.08, u);
    let maxwell = 1.0 - smoothstep(0.0, 0.008, abs(u - 0.165)) * 0.82;
    let colombo = 1.0 - smoothstep(0.0, 0.006, abs(u - 0.115)) * 0.72;
    return c_edge * (0.24 + 0.15 * sin(u * 130.0) + 0.08 * lut.r) * maxwell * colombo;
  }
  if (u < 0.60) {
    // Dense B ring with rich radial resonance ringlets
    let b_edge = smoothstep(0.205, 0.235, u) * (1.0 - smoothstep(0.585, 0.605, u));
    let fine = 0.86 + 0.14 * sin(u * 340.0 + lut.r * 2.4) * resonance;
    return clamp((0.76 + 0.24 * fine) * b_edge, 0.0, 1.0);
  }
  if (u < 0.67) {
    // Cassini Division + thin Huygens ringlet
    let huygens = exp(-pow((u - 0.628) / 0.004, 2.0)) * 0.28;
    return 0.045 + huygens;
  }
  if (u < 0.96) {
    // A ring with Encke & Keeler gaps
    let encke = 1.0 - smoothstep(0.0, 0.011, abs(u - 0.882)) * 0.92;
    let keeler = 1.0 - smoothstep(0.0, 0.005, abs(u - 0.946)) * 0.85;
    let a_edge = smoothstep(0.665, 0.682, u) * (1.0 - smoothstep(0.945, 0.962, u));
    return clamp((0.56 + 0.22 * resonance) * encke * keeler * a_edge, 0.0, 1.0);
  }
  // Braided F ring + subtle outer dust halo sheen
  let f_ring = exp(-pow((u - 0.976) / 0.0055, 2.0)) * (0.48 + 0.22 * lut.b);
  let dust_halo = smoothstep(0.95, 0.982, u) * (1.0 - smoothstep(0.985, 1.0, u)) * 0.10;
  return clamp(f_ring + dust_halo, 0.0, 1.0);
}

fn outer_giant_ring_density(u: f32, seed: f32) -> f32 {
  if (u <= 0.0 || u >= 1.0) {
    return 0.0;
  }
  let lut = sample_lut(vec3f(u * 4.5 + seed, seed * 1.7, u * 7.2));
  let r1 = exp(-pow((u - (0.24 + 0.08 * seed)) / 0.055, 2.0));
  let r2 = exp(-pow((u - (0.56 - 0.05 * seed)) / 0.042, 2.0));
  let r3 = exp(-pow((u - 0.86) / 0.032, 2.0));
  let micro = 0.72 + 0.28 * sin(u * 185.0 + seed * 11.0) + 0.16 * (lut.a - 0.5);
  return clamp((r1 * 0.52 + r2 * 0.86 + r3 * 0.74) * micro, 0.0, 1.0);
}

// --- analytic 3D Worley craters (height + gradient in one pass) -------------------------

fn hash33_crater(cell: vec3f, salt: f32) -> vec3f {
  var p3 = fract(cell * vec3f(0.1031, 0.1030, 0.0973) + vec3f(salt * 0.137));
  p3 = p3 + dot(p3, p3.yxz + vec3f(33.33));
  return fract((p3.xxy + p3.yxx) * p3.zyx);
}

// Returns vec4f(heightDelta, gradX, gradY, gradZ) in cell-scaled coordinates.
fn crater_field(dir: vec3f, freq: f32, seed: f32, sparsity: f32) -> vec4f {
  let p = dir * freq + vec3f(seed * 17.3, seed * 31.7, seed * 11.1);
  let base_cell = floor(p);

  var min_d2 = 4.0;
  var best_diff = vec3f(0.0);
  var best_hash = vec3f(0.5);

  for (var dz = -1; dz <= 1; dz = dz + 1) {
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        let cell = base_cell + vec3f(f32(dx), f32(dy), f32(dz));
        let h = hash33_crater(cell, seed);
        if (h.y < sparsity) {
          continue;
        }
        let center = cell + vec3f(0.18) + 0.64 * h;
        let diff = p - center;
        let d2 = dot(diff, diff);
        if (d2 < min_d2) {
          min_d2 = d2;
          best_diff = diff;
          best_hash = h;
        }
      }
    }
  }

  if (min_d2 > 3.5) {
    return vec4f(0.0);
  }
  let dist = sqrt(max(min_d2, 1e-8));
  let radius = 0.16 + 0.30 * best_hash.x;
  let r = dist / radius;
  if (r >= 1.45) {
    return vec4f(0.0);
  }

  let radial_dir = best_diff / dist;
  let rim_arg = (r - 0.96) / 0.14;
  let rim = exp(-rim_arg * rim_arg) * 0.28;
  let drim_dr = rim * (-2.0 * rim_arg / 0.14);

  var h_val = 0.0;
  var dh_dr = 0.0;
  if (r < 1.0) {
    let bowl = (r * r - 1.0) * 0.68;
    let dbowl_dr = 2.0 * r * 0.68;
    // Subtle central peak on large craters.
    let peak_w = smoothstep(0.32, 0.45, radius);
    let peak = exp(-pow(r / 0.16, 2.0)) * 0.22 * peak_w;
    let dpeak_dr = peak * (-2.0 * r / (0.16 * 0.16));
    h_val = bowl + rim + peak;
    dh_dr = dbowl_dr + drim_dr + dpeak_dr;
  } else {
    h_val = rim;
    dh_dr = drim_dr;
  }

  let dh_dp = (dh_dr / radius) * freq;
  return vec4f(h_val, radial_dir * dh_dp);
}

// --- planet vertex & fragment shaders -----------------------------------------------------

struct PlanetOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec3f,
  @location(1) atmosphere: f32,
  @location(2) surface: vec3f,
  // x: per-body seed, y: surface class, z: detail 0..1, w: baked cubemap slot (-1 = procedural).
  @location(3) extras: vec4f,
  @location(4) light: vec3f,
  @location(5) view: vec3f,
  @location(6) fade: f32,
  // x: ringInnerRatio, y: ringOuterRatio, z: ringOpacity, w: ringStyle
  @location(7) ring_info: vec4f,
  @location(8) geom_normal: vec3f,
  // x: visualProfile, y: oblateness, z: bodySeed2, w: radiusUnits
  @location(9) visual_info: vec4f,
};

@vertex
fn vs_planet(
  @location(0) local: vec3f,
  @location(1) local_normal: vec3f,
  @location(2) center_radius: vec4f,
  @location(3) color_atmosphere: vec4f,
  // Per-instance: tilt (x), spin (y), seed (z), class (w).
  @location(4) tilt_spin: vec4f,
  // Per-instance: detail (x), ringInnerRatio (y), ringOuterRatio (z), ringOpacity (w).
  @location(5) extra: vec4f,
  // Per-instance: visualProfile (x), oblateness (y), bodySeed2 (z), cubemapSlot (w).
  @location(6) visual_in: vec4f,
) -> PlanetOut {
  let oblateness = max(visual_in.y, 0.5);
  let deformed = vec3f(local.x, local.y * oblateness, local.z);
  let deformed_n = normalize(vec3f(local_normal.x, local_normal.y / oblateness, local_normal.z));

  let spin = tilt_spin.y;
  let tilt = tilt_spin.x;
  let tilted = apply_body_transform(deformed, spin, tilt);
  let world = tilted * center_radius.w + center_radius.xyz;

  var out: PlanetOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.color = color_atmosphere.rgb;
  out.atmosphere = color_atmosphere.w;
  out.surface = local;
  out.extras = vec4f(tilt_spin.z, tilt_spin.w, extra.x, visual_in.w);
  out.light = to_local(normalize(scene.star_center.xyz - world), spin, tilt);
  out.view = to_local(normalize(-world), spin, tilt);
  out.fade = 1.0 - smoothstep(0.15, 0.65, scene.lod_meta.x);
  out.ring_info = vec4f(extra.y, extra.z, abs(extra.w), select(0.0, 1.0, extra.w >= 0.0));
  out.geom_normal = deformed_n;
  out.visual_info = vec4f(visual_in.x, oblateness, visual_in.z, center_radius.w);
  return out;
}

fn earth_clouds(dir: vec3f, seed: f32, drift: f32) -> f32 {
  let spin_p = vec3f(drift, drift * 0.14, drift * 0.35);
  let swirl = vec3f(sin(dir.y * 5.5 + dir.z * 2.4) * 0.07, 0.0, cos(dir.y * 5.5 + dir.x * 2.4) * 0.07);
  let warp = sample_lut(dir * 0.24 + spin_p * 0.55 + vec3f(seed)).rg - vec2f(0.5);
  let p1 = dir * 0.38 + spin_p + swirl + vec3f(warp.x, 0.0, warp.y) * 0.32;
  let p2 = dir * 0.88 + spin_p * 1.25 - swirl + vec3f(seed * 0.41);
  let p3 = dir * 2.35 + spin_p * 1.6 + vec3f(warp.y * 0.24, warp.x * 0.12, seed * 0.77);
  let c1 = sample_lut(p1).r;
  let c2 = sample_lut(p2).b;
  let c3 = sample_lut(p3).a;
  let deck = smoothstep(0.47, 0.74, c1 * 0.52 + c2 * 0.28 + c3 * 0.20);
  return clamp(deck, 0.0, 1.0);
}

fn storm_shape(dir: vec3f, center: vec3f) -> vec4f {
  let angle = acos(clamp(dot(dir, center), -1.0, 1.0));
  let reference = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(center.y) > 0.9);
  let t1 = normalize(cross(center, reference));
  let t2 = cross(center, t1);
  let azimuth = atan2(dot(dir, t2), dot(dir, t1));
  let ragged = (sample_lut(dir * 0.55 + vec3f(0.31)).b - 0.5) * 6.5;
  let spiral = 0.5 + 0.5 * sin(azimuth * 2.0 - angle * 38.0 + ragged);
  let collar = smoothstep(0.46, 0.18, angle);
  let core = smoothstep(0.27, 0.075, angle) * (0.34 + 0.66 * spiral);
  let eye = smoothstep(0.075, 0.012, angle);
  return vec4f(collar, core, eye, angle);
}

fn surface_height_for_profile(dir: vec3f, profile: i32, seed: f32) -> f32 {
  let s_off = vec3f(seed * 0.41, seed * 0.73, seed * 0.19);
  if (profile == 2) {
    // Earth continents: tectonic shapes + sharp coastal archipelagos + mountain chains
    let warp = (sample_lut(dir * 0.18 + s_off).rg - vec2f(0.5)) * 0.36;
    let p = dir * 0.26 + s_off + vec3f(warp.x, warp.y * 0.6, warp.y);
    let cont = sample_lut(p).r;
    let mountain = sample_lut(dir * 0.72 + s_off * 1.4).b;
    let ridge = sample_lut(dir * 1.75 + s_off * 2.1).a;
    let coast_fine = sample_lut(dir * 3.45 + s_off * 2.7).r;
    let micro_crag = sample_lut(dir * 6.20 + s_off * 3.1).b;
    return clamp(cont * 0.68 + mountain * 0.16 + ridge * 0.08 + coast_fine * 0.05 + micro_crag * 0.03, 0.0, 1.0);
  }
  if (profile == 3 || profile == 8 || profile == 13 || profile == 14) {
    // Rocky/cratered/asteroid/comet terrain
    let low = sample_lut(dir * 0.26 + s_off).r;
    let crag = sample_lut(dir * 0.72 + s_off * 1.8).b;
    let grit = sample_lut(dir * 1.65 + s_off * 2.3).a;
    return clamp(low * 0.52 + crag * 0.30 + grit * 0.18, 0.0, 1.0);
  }
  if (profile == 9 || profile == 12) {
    // Icy lineae / Pluto tholin
    let base_h = sample_lut(dir * 0.25 + s_off).r;
    let crack = sample_lut(dir * 0.68 + s_off * 1.5).b;
    return clamp(base_h * 0.65 + crack * 0.35, 0.0, 1.0);
  }
  if (profile == 10) {
    // Io volcanic sulfur
    return clamp(sample_lut(dir * 0.35 + s_off).g * 0.6 + sample_lut(dir * 0.95 + s_off).a * 0.4, 0.0, 1.0);
  }
  return lut_fbm(dir * 1.8, seed);
}

@fragment
fn fs_planet(in: PlanetOut) -> @location(0) vec4f {
  let dir = normalize(in.surface);
  // Uniform-control-flow derivatives so conditional textureSampleGrad on the baked cubemap is valid WGSL.
  let dir_ddx = dpdx(dir);
  let dir_ddy = dpdy(dir);
  if (in.fade <= 0.01) {
    discard;
  }

  let base_geom_n = normalize(in.geom_normal);
  let light = normalize(in.light);
  let view = normalize(in.view);
  let seed = in.extras.x;
  let detail = clamp(in.extras.z, 0.0, 1.0);
  let cube_slot = select(-1, i32(in.extras.w + 0.5), in.extras.w >= -0.5);
  let profile = i32(in.visual_info.x + 0.5);
  let anim_t = scene.star_info.y;
  let ndl_geom = dot(base_geom_n, light);

  var albedo = in.color;
  var emissive = vec3f(0.0);
  var roughness = 0.85;
  var specular_str = 0.0;
  var cloud_cover = 0.0;
  var cloud_shadow = 1.0;
  var polar_ice_mask = 0.0;
  var land_mask = 0.0;
  var mountain_mask = 0.0;
  var lunar_maria = 0.0;
  var coastal_factor = 0.45;
  var normal = base_geom_n;

  if (cube_slot >= 0) {
    let baked_albedo_m = textureSampleGrad(planet_albedo_cube, planet_cube_sampler, dir, cube_slot, dir_ddx, dir_ddy);
    let baked_normal_m = textureSampleGrad(planet_normal_cube, planet_cube_sampler, dir, cube_slot, dir_ddx, dir_ddy);
    albedo = baked_albedo_m.rgb;
    let baked_n = normalize(baked_normal_m.rgb * 2.0 - vec3f(1.0));
    let reg_term = select(1.0, smoothstep(-0.08, 0.35, ndl_geom), profile == 3 || profile == 8 || profile == 9);
    // Keep open Earth ocean specular glint in full f32 precision instead of 8-bit quantized normal steps.
    let ocean_weight = select(1.0, 0.05 + 0.95 * baked_albedo_m.a, profile == 2);
    normal = normalize(mix(base_geom_n, baked_n, detail * reg_term * ocean_weight));

    if (profile == 2) {
      land_mask = baked_albedo_m.a;
      polar_ice_mask = baked_normal_m.a;
      mountain_mask = smoothstep(0.05, 0.22, length(baked_n - base_geom_n));
      coastal_factor = 0.45 + 0.55 * smoothstep(0.0, 0.85, 1.0 - abs(land_mask - 0.55) * 1.8);
      roughness = mix(0.24, 0.88, land_mask);

      let cloud_drift = fract(anim_t * 0.004);
      cloud_cover = earth_clouds(dir, seed, cloud_drift) * clamp(in.atmosphere * 1.15, 0.0, 1.0);
      let sun_tan = normalize(light - dir * dot(light, dir) + vec3f(1e-5));
      let shadow_sample = earth_clouds(normalize(dir + sun_tan * 0.022), seed, cloud_drift);
      cloud_shadow = 1.0 - shadow_sample * clamp(in.atmosphere, 0.0, 1.0) * 0.40;
      specular_str = (1.0 - land_mask) * (1.0 - polar_ice_mask) * (1.0 - cloud_cover * 0.85);
    } else if (profile == 3) {
      roughness = 0.94;
    } else if (profile == 8) {
      lunar_maria = baked_albedo_m.a;
      roughness = 0.96;
    } else if (profile == 9) {
      roughness = 0.58;
    } else if (profile == 10) {
      emissive = vec3f(1.85, 0.48, 0.04) * baked_albedo_m.a * (0.45 + 0.65 * detail);
      roughness = 0.88;
    } else if (profile == 12) {
      roughness = 0.84;
    }
  } else {
    let pole = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(base_geom_n.y) > 0.94);
    let tangent = normalize(cross(pole, base_geom_n));
    let bitangent = cross(base_geom_n, tangent);

    let base_h = surface_height_for_profile(dir, profile, seed);
    let lut_a = sample_lut(dir * 0.45 + vec3f(seed * 0.31, seed * 0.67, seed * 0.13));
    let lut_hi = sample_lut(dir * 1.55 + vec3f(seed * 0.77, seed * 0.19, seed * 0.43));
    coastal_factor = 0.45 + 0.55 * smoothstep(0.16, 0.0, abs(base_h - 0.54));

    var bump_strength = detail * 0.24;
    var crater_grad = vec3f(0.0);
    var crater_h = 0.0;

  if (profile == 8) {
    let ms = vec3f(seed * 0.53, seed * 0.29, seed * 0.71);
    let m_a = sample_lut(dir * 0.14 + ms).r;
    let m_b = sample_lut(dir * 0.29 + ms * 1.4).g;
    lunar_maria = smoothstep(0.46, 0.58, m_a * 0.68 + m_b * 0.32);
  }

  // Analytic multi-scale craters for rocky, icy, asteroid, and Mars-like worlds.
  // Use actual 3D local mesh surface coordinates on irregular asteroids/comets so steep
  // impact basins never cause radial pole-pinching.
  if (profile == 3 || profile == 8 || profile == 9 || profile == 13 || profile == 14) {
    let crater_pos = select(dir, in.surface, profile == 13 || profile == 14);
    let w1 = smoothstep(0.05, 0.32, detail);
    if (w1 > 0.01) {
      let c_sparse1 = select(0.44, 0.36, profile == 8);
      let c_freq1 = select(5.2, 4.4, profile == 8);
      let c1 = crater_field(crater_pos, c_freq1, seed + 0.17, c_sparse1);
      crater_h = c1.x * w1;
      crater_grad = c1.yzw * w1;
      let w2 = smoothstep(0.28, 0.72, detail);
      if (w2 > 0.01 && dot(base_geom_n, light) > -0.22) {
        let c_sparse2 = select(0.48, 0.50, profile == 8);
        let c_freq2 = select(12.5, 11.2, profile == 8);
        let c2 = crater_field(crater_pos, c_freq2, seed * 1.9 + 2.71, c_sparse2);
        crater_h = crater_h + c2.x * 0.46 * w2;
        crater_grad = crater_grad + c2.yzw * 0.46 * w2;
      }
      if (profile == 8) {
        let maria_suppress = 1.0 - lunar_maria * 0.85;
        crater_h = crater_h * maria_suppress;
        crater_grad = crater_grad * maria_suppress;
      }
    }
  }

  // --- Profile-specific surface coloring & physical traits ---
  if (profile == 1) {
    // Venus: dense super-rotating golden-ivory sulfuric clouds with V-chevron bands
    let drift = fract(anim_t * 0.0015);
    let lat = dir.y;
    let chevron = abs(lat) * 2.2;
    let lon_shift = vec3f(drift - chevron * 0.35, drift * 0.08, drift * 0.25);
    let band_n = sample_lut(dir * vec3f(0.22, 0.85, 0.22) + lon_shift + vec3f(seed));
    let swirl = sample_lut(dir * 0.58 + lon_shift * 1.4).b;
    let v_wave = 0.5 + 0.5 * sin(lat * 9.5 + (band_n.r - 0.5) * 3.4 + chevron);
    let cloud_val = clamp(v_wave * 0.48 + band_n.r * 0.32 + swirl * 0.20, 0.0, 1.0);
    let warm_ochre = vec3f(0.68, 0.50, 0.24);
    let cream = vec3f(0.96, 0.88, 0.68);
    albedo = mix(warm_ochre, cream, smoothstep(0.22, 0.82, cloud_val));
    bump_strength = detail * 0.06;
    roughness = 0.92;
  } else if (profile == 2) {
    // Earth: deep oceans, turquoise shelves, forests, deserts, snow, 2-layer clouds, cities & auroras
    let sea_level = 0.515;
    land_mask = smoothstep(sea_level - 0.015, sea_level + 0.018, base_h);
    let shelf = smoothstep(sea_level - 0.085, sea_level + 0.005, base_h);
    let abyss = vec3f(0.022, 0.075, 0.22);
    let coastal = vec3f(0.06, 0.28, 0.42);
    let ocean_col = mix(abyss, coastal, shelf * (0.65 + 0.35 * lut_a.g));

    let elev = clamp((base_h - sea_level) / (1.0 - sea_level), 0.0, 1.0);
    let arid_belt = exp(-pow((abs(dir.y) - 0.28) / 0.15, 2.0));
    let arid = smoothstep(0.38, 0.85, arid_belt * 0.72 + (lut_a.r - 0.45) * 0.85);
    let forest = mix(vec3f(0.12, 0.34, 0.11), vec3f(0.22, 0.44, 0.16), lut_hi.r);
    let desert = mix(vec3f(0.54, 0.44, 0.26), vec3f(0.66, 0.54, 0.33), lut_a.g);
    let highland = vec3f(0.28, 0.25, 0.20);
    var land_col = mix(forest, desert, arid);
    mountain_mask = smoothstep(0.32, 0.72, elev + (lut_hi.b - 0.5) * 0.22);
    land_col = mix(land_col, highland, mountain_mask * 0.75);
    let alpine_snow = smoothstep(0.68, 0.88, elev + abs(dir.y) * 0.24);
    land_col = mix(land_col, vec3f(0.86, 0.90, 0.94), alpine_snow);

    albedo = mix(ocean_col, land_col, land_mask);

    let cap_edge = 0.81 + 0.14 * (lut_a.r - 0.5) - 0.04 * land_mask;
    polar_ice_mask = smoothstep(cap_edge, cap_edge + 0.06, abs(dir.y));
    let ice_col = mix(vec3f(0.72, 0.80, 0.89), vec3f(0.92, 0.95, 0.98), lut_hi.a);
    albedo = mix(albedo, ice_col, polar_ice_mask);

    let cloud_drift = fract(anim_t * 0.004);
    cloud_cover = earth_clouds(dir, seed, cloud_drift) * clamp(in.atmosphere * 1.15, 0.0, 1.0);
    let sun_tan = normalize(light - dir * dot(light, dir) + vec3f(1e-5));
    let shadow_sample = earth_clouds(normalize(dir + sun_tan * 0.022), seed, cloud_drift);
    cloud_shadow = 1.0 - shadow_sample * clamp(in.atmosphere, 0.0, 1.0) * 0.40;

    bump_strength = detail * (0.04 + 0.95 * land_mask * (0.35 + 0.65 * mountain_mask) * (1.0 - polar_ice_mask * 0.7));
    roughness = mix(0.24, 0.88, land_mask);
    specular_str = (1.0 - land_mask) * (1.0 - polar_ice_mask) * (1.0 - cloud_cover * 0.85);
  } else if (profile == 3) {
    // Mars: oxidized iron-ochre highlands, dark basaltic maria/canyons, sharp craters, polar ice
    let basalt_mask = smoothstep(0.42, 0.62, lut_a.r + (lut_hi.b - 0.5) * 0.25);
    let ochre = mix(vec3f(0.56, 0.24, 0.11), vec3f(0.74, 0.38, 0.18), lut_hi.r);
    let basalt = vec3f(0.22, 0.13, 0.09);
    albedo = mix(basalt, ochre, basalt_mask);
    albedo = albedo * (0.90 + 0.22 * clamp(crater_h + 0.5, 0.0, 1.0));
    let cap = smoothstep(0.87 + (lut_a.g - 0.5) * 0.08, 0.93, abs(dir.y));
    albedo = mix(albedo, vec3f(0.88, 0.86, 0.84), cap);
    bump_strength = detail * 0.42;
    roughness = 0.94;
  } else if (profile == 4) {
    // Jupiter: crisp multi-band belts & zones, Kelvin-Helmholtz eddies, festoons & Great Red Spot
    let drift = fract(anim_t * 0.0008);
    let warp = (sample_lut(dir * 0.28 + vec3f(drift, 0.0, seed)).r - 0.5) * 0.08;
    let eddy = (sample_lut(dir * vec3f(0.65, 1.55, 0.65) + vec3f(drift * 1.4, 0.0, seed)).b - 0.5) * 0.28;
    let festoon = (sample_lut(dir * vec3f(1.45, 3.2, 1.45) - vec3f(drift * 1.8, 0.0, seed)).r - 0.5) * 0.20;
    let fine_fest = (sample_lut(dir * vec3f(2.6, 5.4, 2.6) + vec3f(drift * 2.2, 0.0, seed)).g - 0.5) * 0.10;
    let lat = dir.y + warp + eddy * 0.055 + festoon * 0.022 + fine_fest * 0.012;
    let b1 = sin(lat * 26.0);
    let b2 = cos(lat * 52.0 + eddy * 4.2) * 0.36;
    let b3 = sin(lat * 92.0 + festoon * 5.0) * 0.16;
    let zone_val = clamp(0.5 + 0.34 * b1 + 0.24 * b2 + 0.14 * b3 + (lut_hi.r - 0.5) * 0.22, 0.0, 1.0);
    let belt_rust = vec3f(0.46, 0.25, 0.13);
    let belt_ochre = vec3f(0.72, 0.50, 0.31);
    let zone_cream = vec3f(0.95, 0.89, 0.78);
    var color = mix(belt_rust, belt_ochre, smoothstep(0.15, 0.52, zone_val));
    color = mix(color, zone_cream, smoothstep(0.48, 0.86, zone_val));

    // Great Red Spot + secondary white oval
    let grs_dir = normalize(vec3f(0.86, -0.36, 0.36));
    let storm_a = storm_shape(dir, grs_dir);
    color = mix(color, vec3f(0.92, 0.84, 0.72), storm_a.x * 0.45);
    color = mix(color, vec3f(0.74, 0.24, 0.12), storm_a.y * 0.92);
    color = mix(color, vec3f(0.52, 0.16, 0.09), storm_a.z * 0.72);

    let oval_dir = normalize(vec3f(-0.78, -0.44, -0.44));
    let storm_b = storm_shape(dir, oval_dir);
    color = mix(color, vec3f(0.94, 0.91, 0.86), storm_b.y * 0.65);

    let poles = smoothstep(0.76, 0.98, abs(dir.y));
    color = mix(color, vec3f(0.32, 0.34, 0.40), poles * 0.55);
    albedo = color;
    bump_strength = detail * 0.05;
    roughness = 0.86;
  } else if (profile == 5) {
    // Saturn: silky butterscotch/gold/cream bands with subtle zonal shear + north polar hexagon
    let drift = fract(anim_t * 0.0006);
    let shear = (sample_lut(dir * 0.30 + vec3f(drift, 0.0, seed)).r - 0.5) * 0.032;
    let jet = (sample_lut(dir * vec3f(0.85, 2.2, 0.85) + vec3f(drift * 1.3, 0.0, seed)).b - 0.5) * 0.025;
    let micro = (sample_lut(dir * vec3f(1.6, 5.2, 1.6) + vec3f(drift * 1.8, 0.0, seed)).g - 0.5) * 0.018;
    let lat = dir.y + shear + jet + micro;
    let bands = 0.5 + 0.34 * sin(lat * 22.0) + 0.18 * cos(lat * 48.0 + shear * 6.0) + 0.10 * sin(lat * 84.0) + 0.08 * sin(lat * 110.0 + micro * 18.0);
    let fine = sample_lut(dir * vec3f(0.45, 1.9, 0.45) + vec3f(drift)).r;
    let t_band = clamp(bands * 0.72 + fine * 0.28, 0.0, 1.0);
    var color = mix(vec3f(0.62, 0.48, 0.28), vec3f(0.90, 0.80, 0.58), smoothstep(0.2, 0.82, t_band));
    let eq_bright = exp(-pow(dir.y / 0.18, 2.0));
    color = mix(color, vec3f(0.96, 0.90, 0.74), eq_bright * 0.32);

    // North polar hexagon
    let az = atan2(dir.z, dir.x);
    let hex_r = acos(clamp(dir.y, -1.0, 1.0)) * (1.0 + 0.065 * cos(6.0 * az));
    let hex_mask = smoothstep(0.48, 0.30, hex_r);
    color = mix(color, vec3f(0.34, 0.44, 0.48), hex_mask * 0.68);
    let south_pole = smoothstep(0.84, 0.99, -dir.y);
    color = mix(color, vec3f(0.44, 0.46, 0.42), south_pole * 0.45);
    albedo = color;
    bump_strength = detail * 0.03;
    roughness = 0.88;
  } else if (profile == 6) {
    // Uranus: serene aquamarine-cyan methane deck with bright polar hood collar
    let band = 0.5 + 0.5 * sin(dir.y * 10.0 + (lut_a.r - 0.5) * 1.4);
    var color = mix(vec3f(0.34, 0.66, 0.74), vec3f(0.54, 0.82, 0.88), band * 0.45 + lut_a.g * 0.25);
    let polar_hood = smoothstep(0.55, 0.92, abs(dir.y));
    color = mix(color, vec3f(0.70, 0.90, 0.93), polar_hood * 0.42);
    albedo = color;
    bump_strength = 0.0;
    roughness = 0.84;
  } else if (profile == 7) {
    // Neptune: rich cobalt-azure methane bands, Great Dark Spot, bright high-altitude methane cirrus
    let drift = fract(anim_t * 0.0010);
    let band = 0.5 + 0.5 * sin(dir.y * 14.0 + (lut_a.r - 0.5) * 2.2);
    var color = mix(vec3f(0.06, 0.16, 0.52), vec3f(0.14, 0.34, 0.78), band * 0.6 + lut_a.r * 0.3);
    let gds_dir = normalize(vec3f(0.82, -0.32, 0.48));
    let gds = storm_shape(dir, gds_dir);
    color = mix(color, vec3f(0.03, 0.08, 0.32), gds.y * 0.82);
    let cirrus = smoothstep(0.66, 0.84, sample_lut(dir * vec3f(0.45, 2.2, 0.45) + vec3f(drift, 0.0, seed)).b);
    color = mix(color, vec3f(0.80, 0.90, 1.0), cirrus * 0.65);
    albedo = color;
    bump_strength = detail * 0.04;
    roughness = 0.82;
  } else if (profile == 8) {
    // Cratered silicate (Luna, Mercury, Callisto, Ganymede, Ceres, rocky moons)
    let moon_base = mix(in.color, vec3f(0.66, 0.66, 0.65), 0.48);
    let micro_grain = (sample_lut(dir * 5.2 + vec3f(seed * 0.31)).a - 0.5) * 0.14;
    let highland = moon_base * (0.76 + 0.42 * base_h + micro_grain * 0.75);
    let dark_maria = moon_base * (0.30 + micro_grain * 0.30);
    var color = mix(highland, dark_maria, lunar_maria * 0.90);
    // Crater floor darkening + bright rim & rayed impact ejecta halos
    let rim_bright = smoothstep(0.04, 0.24, crater_h);
    let ejecta_rays = smoothstep(0.56, 0.84, lut_hi.b) * smoothstep(0.02, 0.20, crater_h);
    let bowl_dark = smoothstep(-0.08, -0.45, crater_h);
    color = mix(color, color * 0.84, bowl_dark * 0.35);
    color = color + vec3f(0.11, 0.11, 0.108) * (rim_bright + ejecta_rays * 0.78);
    albedo = color;
    bump_strength = detail * mix(0.38, 0.16, lunar_maria);
    roughness = 0.96;
  } else if (profile == 9) {
    // Cryo lineae (Europa, Enceladus, Triton, icy satellites): bright frost + tectonic cracks
    let frost = mix(in.color * 0.78, vec3f(0.92, 0.95, 0.99), 0.35 + 0.55 * base_h);
    let lineae_n = abs(sample_lut(dir * 0.52 + vec3f(seed * 0.47)).b - 0.5);
    let lineae2 = abs(sample_lut(dir * 0.96 + vec3f(seed * 0.91)).r - 0.5);
    let crack = smoothstep(0.06, 0.0, lineae_n) * 0.75 + smoothstep(0.04, 0.0, lineae2) * 0.45;
    let ridge_tint = mix(vec3f(0.46, 0.28, 0.20), vec3f(0.36, 0.48, 0.66), seed);
    albedo = mix(frost, ridge_tint, clamp(crack, 0.0, 0.85));
    albedo = albedo * (0.88 + 0.22 * clamp(crater_h + 0.5, 0.0, 1.0));
    bump_strength = detail * 0.44;
    roughness = 0.58;
  } else if (profile == 10) {
    // Volcanic sulfur (Io): sulfur yellow, chartreuse, rust, SO2 white frost & glowing lava vents
    let sulfur = mix(vec3f(0.72, 0.64, 0.14), vec3f(0.88, 0.82, 0.34), smoothstep(0.30, 0.72, base_h));
    let rust = vec3f(0.62, 0.26, 0.08);
    let frost = vec3f(0.86, 0.88, 0.78);
    var color = mix(sulfur, rust, smoothstep(0.55, 0.78, lut_a.g) * 0.78);
    color = mix(color, frost, smoothstep(0.74, 0.88, lut_hi.r) * 0.55);
    let caldera_noise = sample_lut(dir * 0.85 + vec3f(seed * 0.71)).g;
    let caldera = smoothstep(0.72, 0.84, caldera_noise);
    color = mix(color, vec3f(0.06, 0.05, 0.04), caldera * 0.88);
    let lava_vents = smoothstep(0.81, 0.91, caldera_noise) * (0.45 + 0.55 * lut_hi.a);
    emissive = vec3f(1.85, 0.48, 0.04) * lava_vents * (0.45 + 0.65 * detail);
    albedo = color;
    bump_strength = detail * 0.34;
    roughness = 0.88;
  } else if (profile == 11) {
    // Titan haze: warm amber-ochre photochemical smog bands, subtle zonal waves & dark polar vortex
    let lat_warp = dir.y + (lut_a.r - 0.5) * 0.09;
    let band = 0.5 + 0.32 * sin(lat_warp * 11.0) + 0.18 * cos(lat_warp * 23.0 + lut_hi.b * 2.4);
    let haze_detail = sample_lut(dir * vec3f(0.65, 1.8, 0.65) + vec3f(seed * 0.41)).g;
    var color = mix(vec3f(0.56, 0.35, 0.13), vec3f(0.86, 0.62, 0.29), clamp(band * 0.62 + base_h * 0.24 + haze_detail * 0.14, 0.0, 1.0));
    let eq_belt = exp(-pow((dir.y + 0.06) / 0.20, 2.0));
    color = mix(color, vec3f(0.92, 0.71, 0.38), eq_belt * 0.24);
    let polar_hood = smoothstep(0.66, 0.94, abs(dir.y));
    let vortex_ring = exp(-pow((abs(dir.y) - 0.78) / 0.055, 2.0));
    color = mix(color, vec3f(0.28, 0.33, 0.44), polar_hood * 0.58);
    color = mix(color, vec3f(0.46, 0.38, 0.26), vortex_ring * 0.32);
    albedo = color;
    bump_strength = 0.0;
    roughness = 0.90;
  } else if (profile == 12) {
    // Pluto tholin: creamy-white Tombaugh nitrogen-ice basin + reddish-brown Cthulhu tholin plains
    let tholin = mix(vec3f(0.32, 0.14, 0.10), vec3f(0.56, 0.36, 0.26), lut_a.r);
    let heart_dir = normalize(vec3f(0.76, 0.12, 0.64));
    let heart_d = acos(clamp(dot(dir, heart_dir), -1.0, 1.0)) + (lut_a.b - 0.5) * 0.25;
    let nitrogen_basin = smoothstep(0.68, 0.34, heart_d);
    let frost_plains = smoothstep(0.64, 0.82, base_h);
    albedo = mix(tholin, vec3f(0.86, 0.82, 0.76), clamp(nitrogen_basin + frost_plains * 0.55, 0.0, 1.0));
    bump_strength = detail * 0.38;
    roughness = 0.84;
  } else if (profile == 13) {
    // Craggy asteroid (Vesta, Quaoar, Hektor, Phobos, Deimos, belt rocks)
    let regolith = in.color * (0.48 + 0.72 * base_h + 0.22 * (lut_hi.a - 0.5));
    let rim_hi = smoothstep(0.04, 0.22, crater_h);
    let pit_lo = smoothstep(-0.08, -0.42, crater_h);
    var color = mix(regolith, regolith * 0.52, pit_lo * 0.7);
    color = color + in.color * 0.24 * rim_hi;
    albedo = color;
    bump_strength = detail * 0.72;
    roughness = 0.98;
  } else if (profile == 14) {
    // Comet nucleus: ultra-dark porous charcoal-dust crust + bright exposed water-ice frost seams
    let dust_crust = mix(vec3f(0.055, 0.052, 0.050), vec3f(0.14, 0.13, 0.125), base_h);
    let ice_seams = smoothstep(0.66, 0.82, lut_hi.b) * smoothstep(0.45, 0.75, base_h);
    albedo = mix(dust_crust, vec3f(0.68, 0.78, 0.88), ice_seams * 0.82);
    let sun_ndl = max(dot(base_geom_n, light), 0.0);
    let jet_vents = smoothstep(0.76, 0.90, lut_hi.a) * smoothstep(0.30, 0.85, sun_ndl);
    emissive = vec3f(0.28, 0.52, 0.75) * jet_vents * 0.85;
    bump_strength = detail * 0.68;
    roughness = 0.96;
  } else {
    albedo = in.color * (0.65 + 0.60 * base_h);
  }

    // --- Perturb local normal from LUT micro-relief + analytic crater gradients ---
    if (bump_strength > 0.02) {
      let eps = 0.018;
      let h_t = surface_height_for_profile(normalize(dir + tangent * eps), profile, seed);
      let h_b = surface_height_for_profile(normalize(dir + bitangent * eps), profile, seed);
      let lut_s_raw = vec2f((h_t - base_h) / eps, (h_b - base_h) / eps) * bump_strength * 0.16;
      let lut_s_len = length(lut_s_raw);
      let lut_slope = select(lut_s_raw, lut_s_raw * (0.16 / lut_s_len), lut_s_len > 0.16);
      let crater_s_raw = vec2f(dot(crater_grad, tangent), dot(crater_grad, bitangent)) * clamp(detail * 0.028, 0.0, 0.028);
      let crater_s_len = length(crater_s_raw);
      let crater_slope = select(crater_s_raw, crater_s_raw * (0.34 / crater_s_len), crater_s_len > 0.34);
      let reg_term = select(1.0, smoothstep(-0.08, 0.35, ndl_geom), profile == 3 || profile == 8 || profile == 9 || profile == 13 || profile == 14);
      let total_s_raw = (lut_slope + crater_slope) * reg_term;
      let total_s_len = length(total_s_raw);
      let total_slope = select(total_s_raw, total_s_raw * (0.38 / total_s_len), total_s_len > 0.38);
      normal = normalize(base_geom_n - tangent * total_slope.x - bitangent * total_slope.y);
    }
  }

  // --- Physical lighting (Oren-Nayar / Lommel-Seeliger regolith vs smooth cloud/ocean) ---
  let small_world = 1.0 - detail;
  let wrap = 0.06 + 0.90 * small_world * small_world;
  let reg_wrap = select(wrap, max(wrap, 0.10), profile == 8);
  var ndl = dot(normal, light);
  if (ndl_geom > 0.0 && (profile == 8 || profile == 13 || profile == 14)) {
    ndl = max(ndl, ndl_geom * 0.55);
  }
  let ndv = max(dot(normal, view), 0.001);

  var diffuse = pow(clamp((ndl + reg_wrap) / (1.0 + reg_wrap), 0.0, 1.0), 0.92);
  if (profile == 8 || profile == 13 || profile == 14) {
    // Lommel-Seeliger dusty regolith factor keeps cratered limbs physically bright & crisp
    let l_pos = max(ndl, 0.0);
    let lommel = (2.0 * l_pos) / max(l_pos + ndv, 0.18);
    diffuse = mix(diffuse, lommel * 0.78, 0.38 * detail);
  }

  // Ring-casts-shadow-on-planet in the local equatorial plane (`y = 0`), respecting oblateness.
  if (in.ring_info.z > 0.01 && abs(light.y) > 1e-4) {
    let shadow_pos = vec3f(dir.x, dir.y * in.visual_info.y, dir.z);
    let t_plane = -shadow_pos.y / light.y;
    if (t_plane > 0.0) {
      let hit = shadow_pos + light * t_plane;
      let r_ratio = length(hit.xz);
      if (r_ratio > in.ring_info.x && r_ratio < in.ring_info.y) {
        let u = (r_ratio - in.ring_info.x) / max(in.ring_info.y - in.ring_info.x, 1e-4);
        let density = select(
          outer_giant_ring_density(u, seed),
          saturn_ring_density(u, seed),
          in.ring_info.w >= 0.5,
        );
        diffuse = diffuse * (1.0 - density * in.ring_info.z * 0.86);
      }
    }
  }

  let lin_albedo = pow(max(albedo, vec3f(0.0)), vec3f(2.0));
  let lin_emissive = pow(max(emissive, vec3f(0.0)), vec3f(1.5)) * 2.2;
  let ambient = select(0.0045, 0.014, profile >= 4 && profile <= 7) + 0.020 * small_world * small_world;
  let surface_shadow = mix(1.0, cloud_shadow, smoothstep(0.0, 0.4, ndl_geom));

  let has_atmo = in.atmosphere > 0.02 && profile != 13 && profile != 14;
  let atmo_w = clamp(in.atmosphere, 0.0, 1.0);
  let is_gas_profile = profile == 1 || (profile >= 4 && profile <= 7);
  let star_tint = select(
    vec3f(1.0),
    mix(vec3f(1.0), planck_blackbody_rgb(max(scene.star_info.x, 2200.0)), 0.45),
    has_atmo,
  );
  var t_sun = vec3f(1.0);
  var ms_sky = vec3f(0.0);
  var atmo_layer = 0;
  if (has_atmo) {
    atmo_layer = profile_to_atmo_layer(profile);
    t_sun = sample_atmo_trans(ATMO_R_BOTTOM_KM + 0.5, ndl_geom, atmo_layer);
    ms_sky = sample_atmo_ms(ATMO_R_BOTTOM_KM + 0.5, ndl_geom, atmo_layer);
  }
  let direct_sun = mix(vec3f(1.0), t_sun, select(0.0, atmo_w * select(1.0, 0.42, is_gas_profile), has_atmo)) * star_tint;
  var color = lin_albedo * (ambient + diffuse * 1.45 * surface_shadow * direct_sun) + lin_emissive;
  if (has_atmo) {
    color = color + lin_albedo * ms_sky * star_tint * atmo_w * 0.52;
  }

  // Specular sun glint on Earth oceans (linear HDR micro-roughness highlight).
  if (specular_str > 0.01) {
    let half_v = normalize(light + view);
    let ndh = max(dot(normal, half_v), 0.0);
    let glint = pow(ndh, 52.0) * 1.9 + pow(ndh, 12.0) * 0.14;
    color = color + vec3f(1.0, 0.95, 0.84) * mix(vec3f(1.0), t_sun, 0.65 * atmo_w) * star_tint * glint * specular_str * smoothstep(-0.05, 0.25, ndl_geom);
  }

  // Earth 2-layer clouds + night-side city lights + polar auroral ovals.
  if (profile == 2) {
    let night_mask = smoothstep(0.04, -0.22, ndl_geom);
    if (night_mask > 0.01) {
      let metro_n = sample_lut(dir * 0.45 + vec3f(seed * 0.31, seed * 0.67, seed * 0.13)).g;
      let metro_region = smoothstep(0.50, 0.78, metro_n);
      let fine_cities = sample_lut(dir * 5.6 + vec3f(seed * 0.37)).a;
      let micro_sparks = sample_lut(dir * 12.4 + vec3f(seed * 0.81)).b;
      let city_pinpoints = pow(smoothstep(0.56, 0.86, fine_cities), 2.0) * smoothstep(0.42, 0.80, micro_sparks);
      let habitable = land_mask * (1.0 - mountain_mask * 0.85) * (1.0 - polar_ice_mask);
      let temp_band = 1.0 - smoothstep(0.48, 0.78, abs(dir.y));
      let city_glow = metro_region * city_pinpoints * coastal_factor * habitable * temp_band * night_mask * (1.0 - cloud_cover * 0.70);
      color = color + vec3f(1.85, 0.92, 0.28) * city_glow * (0.45 + 1.35 * detail);
    }

    let aurora_lat = exp(-pow((abs(dir.y) - 0.908) / 0.014, 2.0));
    if (aurora_lat > 0.01) {
      let aurora_t = fract(anim_t * 0.004);
      let az_break = smoothstep(0.58, 0.86, sample_lut(dir * 0.85 + vec3f(0.17, 0.0, 0.43)).r);
      let curtain = sample_lut(dir * 2.8 + vec3f(aurora_t, 0.0, aurora_t * 0.7)).b;
      let aurora_vis = aurora_lat * az_break * smoothstep(0.66, 0.92, curtain) * smoothstep(-0.18, -0.45, ndl_geom);
      let aurora_tint = sample_lut(dir * 1.55 + vec3f(seed * 0.77, seed * 0.19, seed * 0.43)).r;
      let aurora_col = mix(vec3f(0.08, 0.82, 0.22), vec3f(0.28, 0.10, 0.72), aurora_tint);
      color = color + aurora_col * aurora_vis * 0.45;
    }

    let cloud_ndl = clamp((ndl_geom + 0.14) / 1.14, 0.0, 1.0);
    let cloud_relief = 0.92 + 0.14 * (sample_lut(dir * 2.1 + vec3f(anim_t * 0.002)).r - 0.5);
    let cloud_lit = vec3f(0.84, 0.88, 0.96)
      * (ambient + pow(cloud_ndl, 0.85) * 1.08 * mix(vec3f(1.0), t_sun, atmo_w * 0.72) * star_tint + ms_sky * 0.35)
      * cloud_relief;
    color = mix(color, cloud_lit, cloud_cover * 0.84);
  }

  // Subtle limb darkening on dense cloud/gas giants + Hillaire grazing aerial perspective.
  let limb_p = pow(clamp(ndv, 0.0, 1.0), select(0.22, 0.42, profile >= 4 && profile <= 7));
  color = color * mix(0.76, 1.0, limb_p);

  if (has_atmo) {
    let p_surf = atmo_table.entries[atmo_layer];
    let air_tint = normalize(max(p_surf.rayleigh.xyz + p_surf.mie.xyz * 0.45, vec3f(1e-4))) * 0.42;
    let aerial_t = clamp((1.0 - ndv) * (1.0 - ndv) * atmo_w * select(0.32, 0.10, is_gas_profile), 0.0, 0.42);
    let aerial_col = (ms_sky + t_sun * air_tint * max(ndl_geom, 0.0)) * star_tint;
    color = mix(color, aerial_col, aerial_t);
  }

  return vec4f(max(color, vec3f(0.0)), in.fade);
}

// --- Dedicated Outer Rayleigh + Mie Atmosphere Shell ---------------------------------------

struct AtmoOut {
  @builtin(position) position: vec4f,
  @location(0) local_pos: vec3f,
  @location(1) cam_local: vec3f,
  @location(2) sun_local: vec3f,
  @location(3) atmo_info: vec4f, // x: atmoScale, y: atmosphere, z: visualProfile, w: fade
  @location(4) base_color: vec3f,
};

@vertex
fn vs_atmosphere(
  @location(0) local: vec3f,
  @location(1) local_normal: vec3f,
  @location(2) center_radius: vec4f,
  @location(3) color_atmosphere: vec4f,
  @location(4) tilt_spin: vec4f,
  @location(5) extra: vec4f,
  @location(6) visual_in: vec4f,
) -> AtmoOut {
  let oblateness = max(visual_in.y, 0.5);
  let profile_i = i32(visual_in.x + 0.5);
  let is_titan = profile_i == 11;
  let is_gas = profile_i >= 4 && profile_i <= 7;
  let atmo_scale = 1.0 + select(
    select(
      0.028 + 0.040 * clamp(color_atmosphere.w, 0.0, 1.0),
      0.016 + 0.020 * clamp(color_atmosphere.w, 0.0, 1.0),
      is_gas,
    ),
    0.050 + 0.055 * clamp(color_atmosphere.w, 0.0, 1.0),
    is_titan,
  );
  let deformed = vec3f(local.x, local.y * oblateness, local.z) * atmo_scale;

  let spin = tilt_spin.y;
  let tilt = tilt_spin.x;
  let tilted = apply_body_transform(deformed, spin, tilt);
  let world = tilted * center_radius.w + center_radius.xyz;

  // Transform camera & sun into normalized un-oblate unit-planet space (`R_planet = 1`).
  let inv_r = 1.0 / max(center_radius.w, 1e-7);
  let cam_unscaled = to_local(-center_radius.xyz * inv_r, spin, tilt);
  let cam_local = vec3f(cam_unscaled.x, cam_unscaled.y / oblateness, cam_unscaled.z);
  let sun_unscaled = to_local(normalize(scene.star_center.xyz - center_radius.xyz), spin, tilt);
  let sun_local = normalize(vec3f(sun_unscaled.x, sun_unscaled.y / oblateness, sun_unscaled.z));

  var out: AtmoOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.local_pos = local * atmo_scale;
  out.cam_local = cam_local;
  out.sun_local = sun_local;
  out.atmo_info = vec4f(
    atmo_scale,
    color_atmosphere.w,
    visual_in.x,
    1.0 - smoothstep(0.15, 0.65, scene.lod_meta.x),
  );
  out.base_color = color_atmosphere.rgb;
  return out;
}

fn intersect_sphere(ro: vec3f, rd: vec3f, r: f32) -> vec2f {
  let b = dot(ro, rd);
  let c = dot(ro, ro) - r * r;
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2f(1.0, -1.0);
  }
  let s = sqrt(disc);
  return vec2f(-b - s, -b + s);
}

@fragment
fn fs_atmosphere(in: AtmoOut) -> @location(0) vec4f {
  let fade = in.atmo_info.w;
  let atmo_amt = in.atmo_info.y;
  if (fade <= 0.01 || atmo_amt <= 0.02) {
    discard;
  }

  let atmo_scale = in.atmo_info.x;
  let profile = i32(in.atmo_info.z + 0.5);
  let ro = in.cam_local;
  let rd = normalize(in.local_pos - in.cam_local);
  let sun = normalize(in.sun_local);

  let hit_outer = intersect_sphere(ro, rd, atmo_scale);
  if (hit_outer.x > hit_outer.y || hit_outer.y <= 0.0) {
    discard;
  }

  let t_start = max(hit_outer.x, 0.0);
  var t_end = hit_outer.y;
  let ro_dot_rd = dot(ro, rd);
  let b_min = select(length(ro), length(ro - rd * ro_dot_rd), ro_dot_rd < 0.0);
  let hit_inner = intersect_sphere(ro, rd, 0.997);
  let hits_planet = hit_inner.x <= hit_inner.y && hit_inner.x > 0.0;
  let rim_blend = smoothstep(0.997, 1.006, b_min);
  if (hits_planet) {
    t_end = min(t_end, hit_inner.x);
  } else if (ro_dot_rd < 0.0) {
    // Smooth C0 continuation across the inscribed-sphere tangent b_min = 0.997 (no chord jump, no planet interior marching).
    let t_tangent = max(t_start, -ro_dot_rd);
    t_end = mix(min(t_end, t_tangent), t_end, rim_blend);
  }

  let seg_len = t_end - t_start;
  if (seg_len <= 1e-5) {
    discard;
  }

  let layer = profile_to_atmo_layer(profile);
  let p = atmo_table.entries[layer];
  let shell_thickness = max(atmo_scale - 1.0, 1e-4);
  let density_scale = pow(clamp(atmo_amt, 0.0, 1.0), 0.55);

  let mu = dot(rd, sun);
  let phase_r = (3.0 / (16.0 * ATMO_PI)) * (1.0 + mu * mu);
  let g = p.extra.z;
  let g2 = g * g;
  let phase_m = (1.0 - g2) / (4.0 * ATMO_PI * pow(max(1.0 + g2 - 2.0 * g * mu, 0.08), 1.5));

  let steps = 8;
  let dt = seg_len / f32(steps);
  let dt_km_base = dt * (ATMO_HEIGHT_KM / shell_thickness) * density_scale;
  const E_SUN: f32 = 8.5;

  var inscatter = vec3f(0.0);
  var throughput = vec3f(1.0);

  for (var i = 0; i < 8; i = i + 1) {
    let t = t_start + (f32(i) + 0.5) * dt;
    let pos = ro + rd * t;
    let r_pos = length(pos);
    let h = clamp((r_pos - 1.0) / shell_thickness, 0.0, 1.0);
    let h_km = h * ATMO_HEIGHT_KM;
    let r_km = ATMO_R_BOTTOM_KM + h_km;

    let rho = eval_atmo_density(h_km, p) * (1.0 - smoothstep(0.84, 1.0, h));
    let sigma_r = p.rayleigh.xyz * rho.x;
    let sigma_m_scat = p.mie.xyz * rho.y;
    let sigma_ext = sigma_r + sigma_m_scat * p.absorption.w + p.absorption.xyz * rho.z;

    let mu_s = dot(pos / max(r_pos, 1e-4), sun);
    let t_sun = sample_atmo_trans(r_km, mu_s, layer);
    let ms = sample_atmo_ms(r_km, mu_s, layer);

    let mu_h = -sqrt(max(0.0, 1.0 - (ATMO_R_BOTTOM_KM / r_km) * (ATMO_R_BOTTOM_KM / r_km)));
    let sun_vis = smoothstep(mu_h - 0.016, mu_h + 0.028, mu_s);
    let ms_night_gate = smoothstep(-0.30, 0.06, mu_s);

    var s_tot = (sigma_r * phase_r + sigma_m_scat * phase_m) * t_sun * sun_vis * E_SUN
      + (sigma_r + sigma_m_scat) * ms * ms_night_gate * E_SUN;
    // Titan's detached upper blue-violet nitrile haze shell integrated smoothly along the limb.
    if (profile == 11) {
      let upper_band = smoothstep(0.50, 0.72, h) * (1.0 - smoothstep(0.76, 0.96, h))
        * smoothstep(0.990, 1.006, b_min);
      s_tot = s_tot + vec3f(0.0011, 0.0020, 0.0062) * phase_r * t_sun * sun_vis * upper_band * E_SUN;
    }
    let step_t = exp(-sigma_ext * dt_km_base);
    inscatter = inscatter + throughput * (s_tot - s_tot * step_t) / max(sigma_ext, vec3f(1e-5));
    throughput = throughput * step_t;
  }

  // Smooth continuous horizon attenuation across the icosphere limb + Planck stellar scatter tint.
  let star_tint = mix(vec3f(1.0), planck_blackbody_rgb(max(scene.star_info.x, 2200.0)), 0.55);
  let disc_atten = mix(0.34, 1.0, smoothstep(0.975, 1.012, b_min));
  let out_rgb = inscatter * star_tint * p.extra.w * disc_atten * fade;

  let is_gas = profile == 1 || (profile >= 4 && profile <= 7);
  let avg_trans = clamp(dot(throughput, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  let eff_trans = mix(1.0, avg_trans, select(1.0, 0.28 + 0.72 * rim_blend, is_gas));
  return vec4f(max(out_rgb, vec3f(0.0)), mix(1.0, eff_trans, fade));
}

// --- Planetary Rings (Saturn & outer giants) ---------------------------------------------

struct RingOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec3f,
  @location(2) opacity: f32,
  // x: innerNorm, y: planetRadius, z: style, w: seed
  @location(3) ring_info: vec4f,
  @location(4) world_pos: vec3f,
  @location(5) planet_center: vec3f,
  @location(6) fade: f32,
  @location(7) ring_normal: vec3f,
};

@vertex
fn vs_ring(
  @builtin(vertex_index) index: u32,
  @location(0) center_outer: vec4f,
  @location(1) color_opacity: vec4f,
  // x: tiltRad, y: innerNorm, z: planetRadius, w: style
  @location(2) ring_info_in: vec4f,
  @location(3) ring_extra: vec4f,
) -> RingOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];
  let outer = center_outer.w;
  let local_eq = vec3f(corner.x * outer, 0.0, corner.y * outer);

  let tilt = ring_info_in.x;
  let ct = cos(tilt);
  let st = sin(tilt);
  let tilted = vec3f(local_eq.x, ct * local_eq.y - st * local_eq.z, st * local_eq.y + ct * local_eq.z);
  let world = center_outer.xyz + tilted;

  var out: RingOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.uv = corner;
  out.color = color_opacity.rgb;
  out.opacity = color_opacity.w;
  out.ring_info = vec4f(ring_info_in.y, ring_info_in.z, ring_info_in.w, ring_extra.x);
  out.world_pos = world;
  out.planet_center = center_outer.xyz;
  out.fade = 1.0 - smoothstep(0.15, 0.65, scene.lod_meta.x);
  out.ring_normal = vec3f(0.0, ct, st);
  return out;
}

@fragment
fn fs_ring(in: RingOut) -> @location(0) vec4f {
  // Compute derivative in uniform control flow before any discard.
  let r_norm = length(in.uv);
  let inner = in.ring_info.x;
  let u = (r_norm - inner) / max(1.0 - inner, 1e-4);
  let u_aa = max(fwidth(u), 1e-4);
  if (in.fade <= 0.01 || r_norm > 1.0 || r_norm < inner) {
    discard;
  }
  let style = in.ring_info.z;
  let seed = in.ring_info.w;
  var density = select(outer_giant_ring_density(u, seed), saturn_ring_density(u, seed), style >= 0.5);
  // Edge anti-aliasing across outer/inner bounds and fine divisions
  density = density * smoothstep(0.0, u_aa * 1.2, u) * smoothstep(1.0, 1.0 - u_aa * 1.2, u);
  let alpha = clamp(density * in.opacity * in.fade, 0.0, 0.96);
  if (alpha <= 0.004) {
    discard;
  }

  // Analytical planet-casts-shadow-on-ring with soft penumbra.
  let to_sun = normalize(scene.star_center.xyz - in.world_pos);
  let oc = in.world_pos - in.planet_center;
  let b = dot(oc, to_sun);
  var sun_shadow = 1.0;
  if (b < 0.0) {
    let c2 = max(0.0, dot(oc, oc) - b * b);
    let r_planet = in.ring_info.y;
    sun_shadow = smoothstep(r_planet * 0.94, r_planet * 1.08, sqrt(c2));
  }

  // Color temperature bands + azimuthal ice-clump sparkle.
  let angle = atan2(in.uv.y, in.uv.x);
  let clump = sample_lut(vec3f(u * 4.2, cos(angle) * 0.8, sin(angle) * 0.8 + seed)).a;
  let c_tint = mix(vec3f(0.72, 0.75, 0.82), vec3f(1.08, 0.98, 0.86), smoothstep(0.18, 0.42, u));
  let band_tint = mix(c_tint, vec3f(0.95, 0.90, 0.84), smoothstep(0.65, 0.95, u));

  // Opposition surge (Seeliger backscatter) + backlit Mie forward scatter + grazing optical depth boost.
  let to_eye = normalize(-in.world_pos);
  let ring_n = normalize(in.ring_normal);
  let opposition = pow(max(0.0, dot(to_sun, to_eye)), 10.0) * 0.45;
  let forward_mie = pow(max(0.0, dot(-to_sun, to_eye)), 5.0) * (1.0 - density * 0.55) * 0.65;
  let grazing_boost = mix(1.0, 1.28, smoothstep(0.45, 0.08, abs(dot(to_eye, ring_n))));
  let scatter = (0.86 + opposition + forward_mie + 0.14 * (clump - 0.5)) * grazing_boost;
  let lin_col = pow(max(in.color * band_tint, vec3f(0.0)), vec3f(2.0));
  let lit = (0.012 + 0.988 * sun_shadow * scatter) * lin_col;
  return vec4f(lit, alpha);
}

// --- Star Billboard, 3D Photosphere & Prominences -----------------------------------------

fn wavelength_limb_darkening(mu: f32, temp_k: f32) -> vec3f {
  let one_m = clamp(1.0 - mu, 0.0, 1.0);
  let hot_t = clamp((temp_k - 6200.0) / 6000.0, 0.0, 1.0);
  let u1 = mix(vec3f(0.46, 0.58, 0.74), vec3f(0.28, 0.36, 0.46), hot_t);
  let u2 = mix(vec3f(0.24, 0.24, 0.22), vec3f(0.18, 0.18, 0.18), hot_t);
  return max(vec3f(0.07), vec3f(1.0) - u1 * one_m - u2 * (one_m * one_m));
}

fn star_curl_advect(p: vec3f, seed: f32) -> vec3f {
  let s = vec3f(seed * 0.31, seed * 0.67, seed * 0.43);
  let field = sample_lut(p * 0.72 + s).rgb - vec3f(0.5);
  return cross(p, field);
}

fn sample_granulation(q: vec3f) -> f32 {
  let cell_a = sample_lut(q * 3.10).g;
  let cell_b = sample_lut(q * 6.40 + vec3f(0.19, 0.43, 0.11)).a;
  let super_g = sample_lut(q * 1.25).r;
  let raw = cell_a * 0.52 + cell_b * 0.30 + super_g * 0.18;
  return smoothstep(0.16, 0.84, raw);
}

struct StarOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

struct StarCoreOut {
  @builtin(position) position: vec4f,
  @location(0) local_pos: vec3f,
  @location(1) world_normal: vec3f,
  @location(2) world_pos: vec3f,
};

struct ProminenceOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  // x: isStreamer (0 = arch, 1 = streamer), y: phaseSeed, z: intensity, w: fade
  @location(1) prom_meta: vec4f,
};

fn star_glow(uv: vec2f, core_ratio: f32) -> f32 {
  let d = length(uv);
  let r_out = max(0.0, d - core_ratio) / max(1.0 - core_ratio, 0.1);
  let dir3 = normalize(scene.camera_right.xyz * uv.x + scene.camera_up.xyz * uv.y + vec3f(1e-5));
  let t_flow = scene.star_info.y * 0.025;
  // Radius-varying 3D coronal sampling with steep exponential decay so the corona vanishes cleanly before the quad edge.
  let plume_a = sample_lut(dir3 * (0.45 + d * 1.45) - dir3 * t_flow);
  let plume_b = sample_lut(dir3 * (0.95 + d * 2.20) - dir3 * (t_flow * 0.65) + vec3f(0.31, 0.17, 0.43));
  let fine_plume = 0.65 + 0.42 * plume_a.b + 0.26 * plume_b.r;
  let edge_fade = pow(smoothstep(0.90, 0.18, r_out), 2.0);
  let corona = exp(-r_out * 9.5) * 0.52 * fine_plume * edge_fade;
  let halo = exp(-r_out * 5.6) * 0.042 * pow(smoothstep(0.92, 0.12, r_out), 2.0);
  // Delicate 4-point optical diffraction spikes
  let spike = (
    exp(-abs(uv.x) * 72.0) * exp(-abs(uv.y) * 3.8) +
    exp(-abs(uv.y) * 72.0) * exp(-abs(uv.x) * 3.8)
  ) * smoothstep(0.92, 0.18, d) * 0.16;
  return corona + halo + spike;
}

fn star_shade(raw: f32, surface: f32) -> vec4f {
  let mapped = raw / (0.68 + 0.58 * raw);
  let tint = mix(scene.star_color.rgb, vec3f(1.0, 0.98, 0.95), 0.55 * surface);
  return vec4f(tint * mapped, 1.0);
}

fn star_quad(corner: vec2f, radius: f32) -> vec4f {
  let world = scene.star_center.xyz
    + scene.camera_right.xyz * corner.x * radius
    + scene.camera_up.xyz * corner.y * radius;
  return scene.view_proj * vec4f(world, 1.0);
}

@vertex
fn vs_star(@builtin(vertex_index) index: u32) -> StarOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];
  var out: StarOut;
  out.position = star_quad(corner, scene.star_center.w);
  out.uv = corner;
  return out;
}

@vertex
fn vs_star_core(
  @location(0) local: vec3f,
  @location(1) local_normal: vec3f,
) -> StarCoreOut {
  let world = scene.star_center.xyz + local * scene.star_color.w;
  var out: StarCoreOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.local_pos = local;
  out.world_normal = normalize(local_normal);
  out.world_pos = world;
  return out;
}

@fragment
fn fs_star_core(in: StarCoreOut) -> @location(0) vec4f {
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.45, 0.75, scene.lod_meta.x)) * exit_vis;
  if (fade <= 0.01) {
    discard;
  }

  let world_n = normalize(in.world_normal);
  let to_eye = normalize(-in.world_pos);
  let mu = clamp(dot(world_n, to_eye), 0.0, 1.0);

  let spin = scene.star_info.y * 0.014 + scene.star_info.z * 6.2831;
  // Invert world-to-object spin so photosphere features rotate in lockstep with vs_star_prominence.
  let rot_n = to_local(normalize(in.local_pos), spin, 0.0);

  // Dual-phase curl-advected Voronoi granulation on the true 3D photosphere.
  let swirl = star_curl_advect(rot_n, scene.star_info.z);
  let t_boil = scene.star_info.y * 0.032;
  let p_a = fract(t_boil);
  let p_b = fract(t_boil + 0.5);
  let flow_w = abs(2.0 * p_a - 1.0);
  let q_a = rot_n + swirl * ((p_a - 0.5) * 0.14);
  let q_b = rot_n + swirl * ((p_b - 0.5) * 0.14);
  let gran_a = sample_granulation(q_a);
  let gran_b = sample_granulation(q_b);
  let granules = clamp(mix(gran_a, gran_b, flow_w), 0.0, 1.0);

  // Compact active-region magnetic sunspot pores/groups & bright faculae in mid-latitude belts.
  let active_belt = exp(-pow((abs(rot_n.y) - 0.24) / 0.18, 2.0));
  let spot_region = smoothstep(0.46, 0.68, sample_lut(rot_n * 1.45 + vec3f(scene.star_info.z * 0.37)).r);
  let pore_cell = 1.0 - sample_lut(rot_n * 3.6 + vec3f(scene.star_info.z * 0.61)).g;
  let spot_sub = sample_lut(rot_n * 6.8 + swirl * 0.05).a;
  let pen_tex = sample_lut(rot_n * 5.2 + swirl * 0.08).b;
  let temp_k = max(scene.star_info.x, 1800.0);
  let temp_norm = clamp((temp_k - 3200.0) / 5300.0, 0.0, 1.0);
  let spot_field = spot_region * pore_cell * (0.68 + 0.32 * spot_sub) * (0.25 + 0.75 * active_belt);
  let spot_thresh = mix(0.46, 0.62, temp_norm);
  let umbra = smoothstep(spot_thresh, spot_thresh + 0.075, spot_field);
  let penumbra = smoothstep(spot_thresh - 0.095, spot_thresh + 0.015, spot_field)
    * (1.0 - umbra) * (0.55 + 0.45 * pen_tex);
  let fac_cell = sample_lut(rot_n * 3.4 + vec3f(scene.star_info.z * 0.53)).a;
  let faculae = smoothstep(spot_thresh - 0.17, spot_thresh - 0.05, spot_field)
    * (1.0 - penumbra) * (1.0 - umbra)
    * (0.50 + 0.50 * fac_cell)
    * (0.35 + 0.65 * pow(1.0 - mu, 0.75));

  // Local temperature shifts -> D65-normalized Planck blackbody + wavelength limb darkening.
  let gran_contrast = pow(clamp(granules, 0.0, 1.0), 1.15);
  let t_local = temp_k * (0.78 + 0.42 * gran_contrast) * (1.0 - 0.50 * umbra - 0.24 * penumbra)
    + temp_k * 0.18 * faculae;
  let planck_col = planck_blackbody_rgb(t_local);
  let star_lin = pow(max(scene.star_color.rgb, vec3f(0.0)), vec3f(1.85));
  let base_col = mix(planck_col, star_lin, 0.18);
  let limb = wavelength_limb_darkening(mu, temp_k);

  let intensity = (0.52 + 0.88 * gran_contrast) * (1.0 - 0.88 * umbra - 0.50 * penumbra) + 0.36 * faculae;
  let chromo_hue = mix(vec3f(1.0, 0.22, 0.04), vec3f(0.42, 0.72, 1.0), clamp((temp_k - 6200.0) / 6000.0, 0.0, 1.0));
  let rim_glow = pow(1.0 - mu, 4.4) * 0.52 * (0.55 + 0.45 * granules);
  let col = base_col * limb * intensity * 2.05 + chromo_hue * rim_glow;

  return vec4f(max(col, vec3f(0.0)), fade);
}

fn eval_arch_point(
  u: f32,
  anchor: vec3f,
  tangent: vec3f,
  binormal: vec3f,
  span: f32,
  height: f32,
  lean: f32,
) -> vec3f {
  let angle = (u - 0.5) * span;
  let s_arc = sin(3.14159265 * u);
  let radial_dir = normalize(anchor * cos(angle) + tangent * sin(angle) + binormal * (lean * s_arc));
  let r = 0.985 + height * pow(max(s_arc, 0.0), 0.80);
  return radial_dir * r;
}

@vertex
fn vs_star_prominence(
  @location(0) ribbon_uv: vec4f,
  @location(1) prom_a: vec4f,
  @location(2) prom_b: vec4f,
  @location(3) prom_c: vec4f,
) -> ProminenceOut {
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  let fade = (1.0 - smoothstep(0.22, 0.55, scene.lod_meta.x)) * exit_vis;

  let spin = scene.star_info.y * 0.014 + scene.star_info.z * 6.2831;
  let anchor = normalize(apply_body_transform(prom_a.xyz, spin, 0.0));
  let raw_tan = apply_body_transform(prom_b.xyz, spin, 0.0);
  let tangent = normalize(raw_tan - anchor * dot(raw_tan, anchor));
  let binormal = normalize(cross(anchor, tangent));

  let core_r = scene.star_color.w;
  let u = ribbon_uv.x;
  let v = ribbon_uv.y;
  let is_streamer = prom_a.w < 0.0;

  var p_local = anchor;
  var t_dir = anchor;
  var half_w = prom_c.x;

  if (is_streamer) {
    let len = prom_b.w;
    let spread = prom_c.y;
    let u_prev = max(0.0, u - 0.02);
    let u_next = min(1.0, u + 0.02);
    p_local = anchor * (0.99 + len * u) + tangent * (spread * u * u * len);
    let p_prev = anchor * (0.99 + len * u_prev) + tangent * (spread * u_prev * u_prev * len);
    let p_next = anchor * (0.99 + len * u_next) + tangent * (spread * u_next * u_next * len);
    t_dir = normalize(p_next - p_prev);
    half_w = prom_c.x * (1.0 - 0.52 * u) * (0.55 + 0.45 * smoothstep(0.0, 0.18, u));
  } else {
    let span = prom_a.w;
    let height = prom_b.w;
    let lean = prom_c.y;
    let u_prev = max(0.0, u - 0.02);
    let u_next = min(1.0, u + 0.02);
    p_local = eval_arch_point(u, anchor, tangent, binormal, span, height, lean);
    let p_prev = eval_arch_point(u_prev, anchor, tangent, binormal, span, height, lean);
    let p_next = eval_arch_point(u_next, anchor, tangent, binormal, span, height, lean);
    t_dir = normalize(p_next - p_prev);
    half_w = prom_c.x * (0.38 + 0.62 * sin(3.14159265 * u));
  }

  let world_center = scene.star_center.xyz + p_local * core_r;
  let cam_ref = normalize(-scene.star_center.xyz);
  let n_out_raw = binormal - t_dir * dot(binormal, t_dir);
  let n_out = normalize(select(vec3f(0.0, 1.0, 0.0), n_out_raw, dot(n_out_raw, n_out_raw) > 1e-6));
  let n_in = normalize(cross(n_out, t_dir));
  let w_broad = clamp(dot(binormal, cam_ref), -1.0, 1.0);
  let w_edge = sqrt(max(1.0 - w_broad * w_broad, 1e-4));
  let side = normalize(n_in * w_broad + n_out * w_edge);
  let world = world_center + side * (v * half_w * core_r);
  let view_dir = normalize(-world_center);
  let flat_len = length(cross(t_dir, view_dir));
  let fold_atten = select(0.32 + 0.68 * smoothstep(0.08, 0.50, flat_len), 1.0, is_streamer);

  var out: ProminenceOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.uv = vec2f(u, v);
  out.prom_meta = vec4f(select(0.0, 1.0, is_streamer), prom_c.z, prom_c.w, fade * fold_atten);
  return out;
}

@fragment
fn fs_star_prominence(in: ProminenceOut) -> @location(0) vec4f {
  let fade = in.prom_meta.w;
  if (fade <= 0.01) {
    discard;
  }

  let u = in.uv.x;
  let v = in.uv.y;
  let is_streamer = in.prom_meta.x > 0.5;
  let phase_seed = in.prom_meta.y;
  let intensity = in.prom_meta.z;
  let temp_k = max(scene.star_info.x, 1800.0);
  let flow = scene.star_info.y * 0.065 + phase_seed * 6.0;
  let v_edge = smoothstep(1.0, 0.65, abs(v));

  var col = vec3f(0.0);
  if (is_streamer) {
    let n_a = sample_lut(vec3f(u * 1.6 - flow * 0.55, v * 0.65 + phase_seed, phase_seed * 3.1)).r;
    let n_b = sample_lut(vec3f(u * 3.2 - flow * 0.85, v * 1.25 - phase_seed, phase_seed * 5.7)).b;
    let radial_env = exp(-u * 2.8) * smoothstep(0.0, 0.20, u) * smoothstep(1.0, 0.18, u);
    let cross_env = exp(-v * v * 2.2) * pow(v_edge, 1.4);
    let streamer_col = planck_blackbody_rgb(temp_k * 0.96);
    col = streamer_col * radial_env * cross_env * (0.45 + 0.45 * n_a + 0.30 * n_b) * intensity * 0.52;
  } else {
    let warp = (sample_lut(vec3f(u * 2.2 - flow * 0.8, phase_seed * 4.1, v * 0.6)).r - 0.5) * 0.55;
    let vw = v + warp * sin(3.14159265 * u);
    let fil_a = sample_lut(vec3f(u * 2.8 - flow, vw * 1.15 + phase_seed, phase_seed * 2.7)).g;
    let fil_b = sample_lut(vec3f(u * 5.6 + flow * 0.5, vw * 2.1, phase_seed * 5.3)).a;
    let strands = smoothstep(0.26, 0.86, fil_a * 0.60 + fil_b * 0.40);
    let foot_env = smoothstep(0.0, 0.22, u) * smoothstep(1.0, 0.78, u);
    let core_line = exp(-vw * vw * 3.8) * (0.35 + 0.65 * strands);
    let sheath = exp(-v * v * 1.6) * 0.28 * (0.4 + 0.6 * fil_a);
    let hot_t = clamp((temp_k - 6200.0) / 6000.0, 0.0, 1.0);
    let chromo_col = mix(vec3f(1.0, 0.18, 0.03), vec3f(0.45, 0.75, 1.0), hot_t);
    let plasma_col = mix(planck_blackbody_rgb(temp_k * 0.92), chromo_col, 0.76);
    col = plasma_col * (core_line * 0.68 + sheath) * pow(v_edge, 1.3) * foot_env * intensity * 0.92;
  }

  return vec4f(max(col * fade, vec3f(0.0)), 0.0);
}

@fragment
fn fs_star(in: StarOut) -> @location(0) vec4f {
  let d = length(in.uv);
  let dist_c = max(length(scene.star_center.xyz), scene.star_color.w * 1.02);
  let sin_r = min(scene.star_color.w / dist_c, 0.96);
  let persp_r = scene.star_color.w / sqrt(max(1.0 - sin_r * sin_r, 0.08));
  let core_ratio = min(0.92, persp_r / max(scene.star_center.w, 1e-6));
  if (d >= 1.0) {
    discard;
  }

  let distant_t = smoothstep(0.45, 0.75, scene.lod_meta.x);
  let core_mask = mix(smoothstep(core_ratio * 0.94, core_ratio * 1.03, d), 1.0, distant_t);
  let galaxy_handoff = smoothstep(0.45, 0.85, scene.lod_meta.w);
  let prom_fade = smoothstep(0.45, 0.85, scene.lod_meta.x);
  let r_norm_out = max(0.0, d - core_ratio) / max(1.0 - core_ratio, 0.1);
  let quad_fade = pow(smoothstep(0.95, 0.35, d), 2.2);
  var raw = star_glow(in.uv, core_ratio) * core_mask;

  // Fill the central pinpoint cleanly once the 3D photosphere fades out at interstellar distances.
  let pinpoint = exp(-pow(d / max(core_ratio, 0.06), 2.0) * 1.8) * distant_t * 1.25;
  let inner_env = pow(smoothstep(0.75, 0.0, r_norm_out), 2.0);
  let inner_corona = core_mask * exp(-max(0.0, d - core_ratio) / max(core_ratio * 0.45, 0.02)) * inner_env * 0.12 * (1.0 - prom_fade);
  raw = (raw + inner_corona + pinpoint) * quad_fade;

  let star_lin = pow(max(scene.star_color.rgb, vec3f(0.0)), vec3f(1.85));
  let planck_col = planck_blackbody_rgb(max(scene.star_info.x * 0.94, 2000.0));
  let base_tint = mix(planck_col, star_lin, 0.25);
  let identity = vec3f(0.70, 0.88, 1.0);
  let tinted = mix(base_tint, identity * dot(base_tint, vec3f(0.3333)), 0.72 * galaxy_handoff);
  let exit_vis = clamp(scene.star_info.w, 0.0, 1.0);
  return vec4f(tinted * raw * 1.32 * mix(1.0, 2.8, galaxy_handoff) * exit_vis, 1.0);
}

// --- 3D Keplerian Orbit Lines & Moon Orbits ----------------------------------------------

struct OrbitOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
};

@vertex
fn vs_orbit(
  @location(0) pos_radius: vec4f,
  @location(1) color_alpha: vec4f,
) -> OrbitOut {
  let is_moon = pos_radius.w < 0.0;
  let world = select(scene.star_center.xyz + pos_radius.xyz, pos_radius.xyz, is_moon);
  let eye = length(scene.star_center.xyz);
  let radius = abs(pos_radius.w);

  var out: OrbitOut;
  out.position = scene.view_proj * vec4f(world, 1.0);

  var opacity = 1.0;
  if (is_moon) {
    let dist_to_vertex = length(world);
    opacity = smoothstep(radius * 0.10, radius * 0.45, dist_to_vertex);
  } else {
    let outside = smoothstep(radius * 1.04, radius * 1.55, eye);
    let inSystem = smoothstep(0.65, 1.02, eye);
    let nearClip = smoothstep(0.18, 0.65, length(world));

    var sunFade = 1.0;
    let starClip = scene.view_proj * vec4f(scene.star_center.xyz, 1.0);
    let edgeClip = scene.view_proj
      * vec4f(scene.star_center.xyz + scene.camera_up.xyz * scene.star_color.w, 1.0);
    if (out.position.w > 0.0 && starClip.w > 0.0) {
      let centre = starClip.xy / starClip.w;
      let edge = edgeClip.xy / edgeClip.w;
      let discRadius = length(edge - centre);
      let distance = length(out.position.xy / out.position.w - centre);
      sunFade = smoothstep(0.98, 1.18, distance / max(discRadius, 1e-6));
    }
    opacity = outside * inSystem * nearClip * sunFade;
  }

  let lodFade = 1.0 - smoothstep(0.05, 0.45, scene.lod_meta.x);
  out.color = vec4f(color_alpha.rgb, color_alpha.a * opacity * lodFade);
  return out;
}

@fragment
fn fs_orbit(in: OrbitOut) -> @location(0) vec4f {
  if (in.color.a <= 0.003) {
    discard;
  }
  return vec4f(pow(max(in.color.rgb, vec3f(0.0)), vec3f(2.0)), in.color.a);
}

// --- GPU-Instanced Minor-Body Belts & Trojans (Faceted Phase-Lit Rocks) -------------------

struct BeltOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec4f,
  // x: spinAngle, y: aspectRatio, z: sun2d.x, w: sun2d.y
  @location(2) rock_info: vec4f,
};

@vertex
fn vs_belt(
  @builtin(vertex_index) index: u32,
  @location(0) orbit_a: vec4f,
  @location(1) orbit_b: vec4f,
  @location(2) color_alpha: vec4f,
) -> BeltOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];

  let radiusDisp = orbit_a.x;
  let inc = orbit_a.y;
  let asc = orbit_a.z;
  let m0 = orbit_a.w;
  let rate = orbit_b.x;
  let ecc = orbit_b.y;
  let sizeDisp = orbit_b.z;
  let bright = orbit_b.w;

  let m = m0 + rate * scene.frame_meta.x;
  let e_anom = m + ecc * sin(m);
  let r_scale = 1.0 - ecc * cos(e_anom);
  let ox = cos(e_anom) * radiusDisp * r_scale;
  let oz = sin(e_anom) * radiusDisp * r_scale;

  let ci = cos(inc);
  let si = sin(inc);
  let ty = -si * oz;
  let tz = ci * oz;

  let ca = cos(asc);
  let sa = sin(asc);
  let local_pos = vec3f(ca * ox - sa * tz, ty, sa * ox + ca * tz);
  let center = scene.star_center.xyz + local_pos;

  let dist = max(length(center), 1e-4);
  let min_px_world = (mix(1.35, 0.75, scene.lod_meta.x) * dist) / max(scene.lod_meta.y, 1.0);
  let close_px = mix(6.0, 2.5, smoothstep(0.02, 0.16, dist));
  let max_px_world = (close_px * dist) / max(scene.lod_meta.y, 1.0);
  let rock_r = min(max(sizeDisp, min_px_world), max_px_world);

  let world = center
    + scene.camera_right.xyz * corner.x * rock_r
    + scene.camera_up.xyz * corner.y * rock_r;

  let to_sun = normalize(scene.star_center.xyz - center);
  let to_eye = normalize(-center);
  let phase = 0.55 + 0.45 * clamp(dot(to_sun, to_eye) * 0.5 + 0.5, 0.0, 1.0);
  let lod_fade = 1.0 - smoothstep(0.12, 0.60, scene.lod_meta.x);
  let near_fade = smoothstep(0.004, 0.015, dist);

  let sun_raw = vec2f(dot(to_sun, scene.camera_right.xyz), dot(to_sun, scene.camera_up.xyz));
  let sun_2d = select(vec2f(0.7, 0.7), normalize(sun_raw), length(sun_raw) > 1e-4);
  let spin_angle = m0 * 7.3 + asc * 3.1 + scene.star_info.y * (0.45 + 0.85 * bright);
  let aspect_ratio = 0.64 + 0.34 * fract(m0 * 11.7 + bright * 5.3);

  var out: BeltOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.uv = corner;
  out.color = vec4f(color_alpha.rgb * bright * phase * 1.30, color_alpha.a * lod_fade * near_fade);
  out.rock_info = vec4f(spin_angle, aspect_ratio, sun_2d.x, sun_2d.y);
  return out;
}

@fragment
fn fs_belt(in: BeltOut) -> @location(0) vec4f {
  if (in.color.a <= 0.005) {
    discard;
  }
  let cs = cos(in.rock_info.x);
  let sn = sin(in.rock_info.x);
  let rot_uv = vec2f(cs * in.uv.x - sn * in.uv.y, sn * in.uv.x + cs * in.uv.y);
  let stretched = vec2f(rot_uv.x, rot_uv.y / max(in.rock_info.y, 0.45));
  let d = length(stretched);
  let ang = atan2(stretched.y, stretched.x);
  let poly_r = 0.82 + 0.10 * cos(ang * 3.0 + in.rock_info.y * 9.0) + 0.06 * sin(ang * 5.0 - in.rock_info.y * 5.0);
  if (d > poly_r) {
    discard;
  }

  // 2.5D faceted rock normal + phase shading + subtle mineral glint
  let r_norm = d / poly_r;
  let nz = sqrt(max(0.0, 1.0 - r_norm * r_norm));
  let facet = 0.18 * vec2f(cos(ang * 3.0), sin(ang * 5.0));
  let n2d = stretched / max(poly_r, 1e-4) + facet;
  let n3 = normalize(vec3f(n2d, max(nz, 0.25)));
  let l3 = normalize(vec3f(in.rock_info.z, in.rock_info.w, 0.55));
  let lit = 0.28 + 0.92 * max(dot(n3, l3), 0.0);
  let glint = pow(max(dot(n3, normalize(l3 + vec3f(0.0, 0.0, 1.0))), 0.0), 16.0) * 0.28;
  let edge = smoothstep(poly_r, poly_r * 0.85, d);

  return vec4f(pow(max(in.color.rgb, vec3f(0.0)), vec3f(2.0)) * lit + vec3f(glint * 0.65), in.color.a * edge);
}

// --- Comet Coma, Active Geyser Jets & Filamented Anti-Solar Ion/Dust Tails (3D Volumetric) ---

struct CometOut {
  @builtin(position) position: vec4f,
  @location(0) world_pos: vec3f,
  @location(1) comet_center: vec3f,
  @location(2) tail_dir: vec3f,
  @location(3) tail_tint: vec3f,
  @location(4) dust_tint: vec3f,
  // x: comaRadius, y: tailLength, z: intensity, w: fade
  @location(5) comet_info: vec4f,
  // x: boundOffsetAlongTail, y: boundRadius, z: seed, w: reserved
  @location(6) bound_info: vec4f,
};

fn comet_ign(frag_xy: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(frag_xy, vec2f(0.06711056, 0.00583715))));
}

fn comet_intersect_sphere(ro: vec3f, rd: vec3f, center: vec3f, r: f32) -> vec2f {
  let oc = ro - center;
  let b = dot(oc, rd);
  let c = dot(oc, oc) - r * r;
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2f(1.0, -1.0);
  }
  let s = sqrt(disc);
  return vec2f(-b - s, -b + s);
}

@vertex
fn vs_comet(
  @builtin(vertex_index) index: u32,
  @location(0) center_coma: vec4f,
  @location(1) tail_dir_len: vec4f,
  @location(2) tail_tint_intensity: vec4f,
  @location(3) dust_tint_seed: vec4f,
) -> CometOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];

  let center = center_coma.xyz;
  let coma_r = center_coma.w;
  let tail_dir = normalize(tail_dir_len.xyz);
  let tail_len = tail_dir_len.w;

  // Fixed 3D bounding sphere enclosing both sunward coma/jets and anti-solar ion + curved dust tails.
  let back_ext = coma_r * 2.0;
  let front_ext = max(coma_r * 3.8, tail_len * 1.12);
  let bound_offset = 0.5 * (front_ext - back_ext);
  let half_len = 0.5 * (front_ext + back_ext);
  let bound_w = max(coma_r * 2.4, tail_len * 0.34);
  let bound_r = length(vec2f(half_len, bound_w));
  let bound_center = center + tail_dir * bound_offset;
  let dist_b = length(bound_center);

  var world = vec3f(0.0);
  if (dist_b < bound_r * 1.28) {
    // Inside or very close to the comet volume: place a viewport-filling front quad strictly beyond near plane.
    let dist_c = length(center);
    let z_plane = max(scene.frame_meta.z * 1.5, min(dist_c * 0.35, 0.012));
    let aspect = max(scene.frame_meta.w, 0.5);
    world = scene.camera_forward.xyz * z_plane
      + scene.camera_right.xyz * (corner.x * z_plane * aspect * 1.18)
      + scene.camera_up.xyz * (corner.y * z_plane * 1.18);
  } else {
    // Exterior view: camera-facing proxy shifted to front face of bounding sphere for depth testing & zero tilt-clip.
    let sin_a = min(bound_r / max(dist_b, 1e-6), 0.94);
    let expand = 1.06 / sqrt(max(1.0 - sin_a * sin_a, 0.10));
    let shift = min(bound_r * 0.85, dist_b * 0.5);
    let proxy_center = bound_center - scene.camera_forward.xyz * shift;
    world = proxy_center
      + scene.camera_right.xyz * (corner.x * bound_r * expand)
      + scene.camera_up.xyz * (corner.y * bound_r * expand);
  }

  var out: CometOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.world_pos = world;
  out.comet_center = center;
  out.tail_dir = tail_dir;
  out.tail_tint = tail_tint_intensity.rgb;
  out.dust_tint = dust_tint_seed.rgb;
  out.comet_info = vec4f(
    coma_r,
    tail_len,
    tail_tint_intensity.w,
    1.0 - smoothstep(0.12, 0.60, scene.lod_meta.x),
  );
  out.bound_info = vec4f(bound_offset, bound_r, dust_tint_seed.w, 0.0);
  return out;
}

@fragment
fn fs_comet(in: CometOut) -> @location(0) vec4f {
  let fade = in.comet_info.w;
  if (fade <= 0.01) {
    discard;
  }

  let coma_r = max(in.comet_info.x, 1e-6);
  let tail_len = max(in.comet_info.y, 1e-6);
  let intensity = in.comet_info.z;
  let bound_offset = in.bound_info.x;
  let bound_r = in.bound_info.y;
  let seed = in.bound_info.z;

  // Fixed world-space orthonormal basis anchored strictly to anti-solar `tail_dir` (zero camera roll/flip).
  let t_axis = normalize(in.tail_dir);
  let ref_up = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(t_axis.y) > 0.92);
  let s_axis = normalize(cross(t_axis, ref_up));
  let u_axis = cross(t_axis, s_axis);

  let ro = -in.comet_center;
  let rd = normalize(in.world_pos);
  let bound_hit = comet_intersect_sphere(ro, rd, t_axis * bound_offset, bound_r);
  if (bound_hit.x > bound_hit.y || bound_hit.y <= 0.0) {
    discard;
  }

  let t_start = max(bound_hit.x, 0.0);
  let t_end = bound_hit.y;
  let span = t_end - t_start;
  if (span <= 1e-6) {
    discard;
  }

  // Gently thin close-focus coma/tail optical density so Rosetta-range nucleus views stay gossamer & translucent.
  let cam_dist = length(ro);
  let close_thin = mix(0.08, 0.62, smoothstep(coma_r * 3.0, coma_r * 24.0, cam_dist));
  let anim = fract(scene.star_info.y * 0.05) * 4.0;
  let lin_ion = pow(max(in.tail_tint, vec3f(0.0)), vec3f(1.85));
  let lin_dust = pow(max(in.dust_tint, vec3f(0.0)), vec3f(1.85));

  let steps = 24;
  let dt = span / f32(steps);
  let ch = fract(sin(dot(in.position.xy, vec2f(12.9898, 78.233))) * 43758.5453);
  let jitter = 0.5 + (ch - 0.5) * 0.18;
  let inv_coma = 1.0 / coma_r;
  let inv_tail = 1.0 / tail_len;
  let bound_c = t_axis * bound_offset;
  let nuc_r = coma_r * 0.14;

  var accum_col = vec3f(0.0);
  var accum_alpha = 0.0;

  for (var i = 0; i < 24; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let p = ro + rd * t;
    let bound_env = pow(smoothstep(bound_r * 0.96, bound_r * 0.42, length(p - bound_c)), 1.6);
    if (bound_env <= 0.0) {
      continue;
    }

    let along = dot(p, t_axis);
    let px = dot(p, s_axis);
    let py = dot(p, u_axis);
    let perp2 = px * px + py * py;

    // 1. 1/r^2-style gossamer 3D coma + sunlit jets fading cleanly to exact 0 inside bound_r.
    let c_len = select(0.95, 1.75, along > 0.0) * coma_r;
    let r2_coma = (along * along) / (c_len * c_len) + perp2 * (inv_coma * inv_coma * 1.15);
    let r_coma = sqrt(r2_coma);
    let coma_win = pow(smoothstep(3.2, 0.25, r_coma), 1.6);
    let coma_d = (1.0 / pow(1.0 + r2_coma * 2.8, 2.2)) * coma_win * 0.36;
    var jet_d = 0.0;
    if (along < 0.0 && r_coma < 2.6) {
      let j_cos = clamp(-along / max(length(p), 1e-5), 0.0, 1.0);
      let j_lut = sample_lut(vec3f(along * inv_coma * 0.35, px * inv_coma * 0.45, py * inv_coma * 0.45 + seed)).b;
      let j_soft = smoothstep(nuc_r * 0.4, nuc_r * 1.1, length(p));
      jet_d = exp(-r_coma * 2.2) * pow(j_cos, 3.2) * smoothstep(0.30, 0.85, j_lut) * smoothstep(2.6, 0.3, r_coma) * 0.52 * j_soft;
    }

    // 2. Narrow striated plasma ion rays (+t_axis) + wispy curved dust plume (+s_axis), each windowed to exact 0.
    var ion_d = 0.0;
    var dust_d = 0.0;
    if (along > -coma_r * 0.25 && along < tail_len * 1.05) {
      let u = clamp(along * inv_tail, 0.0, 1.0);
      let tail_gate = smoothstep(-coma_r * 0.25, coma_r * 0.85, along) * (1.0 - smoothstep(0.55, 1.02, u));
      let w_ion_raw = coma_r * (0.24 + 0.54 * u);
      let w_ion = max(w_ion_raw, dt * 0.62);
      let r_ion = sqrt(perp2 / (w_ion * w_ion));
      if (r_ion < 3.4) {
        let rays_n = sample_lut(vec3f(u * 2.2 - anim, px / max(w_ion, 1e-5) * 0.3, py / max(w_ion, 1e-5) * 0.3 + seed));
        let rays = 0.45 + 0.80 * rays_n.b + 0.25 * rays_n.r;
        let ion_win = pow(smoothstep(3.4, 0.4, r_ion), 1.5);
        ion_d = exp(-r_ion * 1.65) * pow(max(0.0, 1.0 - u), 1.35) * tail_gate * ion_win * rays * 0.90 * (w_ion_raw / w_ion);
      }

      let px_dust = px - 0.16 * tail_len * u * u;
      let w_dust_raw = coma_r * (0.50 + 1.85 * u);
      let w_dust = max(w_dust_raw, dt * 0.62);
      let r_dust = sqrt((px_dust * px_dust) / (w_dust * w_dust) + (py * py) / (w_dust * w_dust * 0.55));
      if (r_dust < 3.2) {
        let wisp = 0.55 + 0.65 * sample_lut(vec3f(u * 1.5 - anim * 0.45, px_dust / max(w_dust, 1e-5) * 0.22, seed + 0.41)).r;
        let dust_win = pow(smoothstep(3.2, 0.3, r_dust), 1.6);
        dust_d = exp(-r_dust * 1.85) * pow(max(0.0, 1.0 - u), 1.35) * tail_gate * dust_win * wisp * 0.58 * (w_dust_raw / w_dust);
      }
    }

    let step_weight = (dt * inv_coma) * intensity * fade * close_thin * bound_env * 0.65;
    let step_emit = lin_ion * (coma_d + jet_d + ion_d) + lin_dust * dust_d;
    let step_dens = (coma_d + jet_d + ion_d + dust_d) * step_weight;
    let t_atten = 1.0 - clamp(accum_alpha, 0.0, 0.90);
    accum_col = accum_col + step_emit * step_weight * t_atten;
    accum_alpha = accum_alpha + step_dens * 0.45 * t_atten;
  }

  let out_rgb = accum_col * 0.98;
  if (max(out_rgb.r, max(out_rgb.g, out_rgb.b)) <= 1e-6) {
    discard;
  }
  return vec4f(out_rgb, clamp(accum_alpha, 0.0, 0.85));
}
