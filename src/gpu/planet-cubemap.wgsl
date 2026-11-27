// Compute-baked high-resolution (1024^2 x 6) planetary surface cubemaps + mipmap generator.
//
// Group 0: shared 128^3 3D noise LUT (`noise_lut`, `noise_sampler`).
// Group 1 (bake): uniform `PlanetBakeParams` + optional macro-overlay `texture_2d<f32>` + sampler.
// Group 2 (bake): write-only `texture_storage_2d_array<rgba8unorm, write>` targets for albedo & normal.
//
// Mip downsample entrypoint (`cs_downsample_cubemap`) uses a single bind group (@group(0)) reading
// from a previous mip / scratch 2D-array view and writing to a distinct scratch 2D-array target so
// WebGPU never sees writable + readable views of the same resource in one compute pass.

@group(0) @binding(0) var noise_lut: texture_3d<f32>;
@group(0) @binding(1) var noise_sampler: sampler;

struct PlanetBakeParams {
  // rgb: body base color, w: visualProfile integer encoded as f32
  base_color_profile: vec4f,
  // x: surfaceSeed, y: faceIndex (0..5), z: cacheSlot (0..slots-1), w: faceSize
  seed_params: vec4f,
  // x: macroOverlayWeight (0 = 100% procedural), y/z/w: reserved
  overlay_params: vec4f,
};

@group(1) @binding(0) var<uniform> bake: PlanetBakeParams;
@group(1) @binding(1) var macro_overlay_tex: texture_2d<f32>;
@group(1) @binding(2) var macro_overlay_sampler: sampler;

@group(2) @binding(0) var out_albedo: texture_storage_2d_array<rgba8unorm, write>;
@group(2) @binding(1) var out_normal: texture_storage_2d_array<rgba8unorm, write>;

const PI: f32 = 3.14159265359;

fn sample_lut(p: vec3f) -> vec4f {
  return textureSampleLevel(noise_lut, noise_sampler, fract(p), 0.0);
}

fn lut_fbm(p: vec3f, seed: f32) -> f32 {
  let s = vec3f(seed * 0.37, seed * 0.71, seed * 0.53);
  let a = sample_lut(p * 0.14 + s).r;
  let b = sample_lut(p * 0.31 + s * 1.7 + vec3f(0.23, 0.41, 0.17)).r;
  return a * 0.65 + b * 0.35;
}

fn cube_face_dir(face: u32, u: f32, v: f32) -> vec3f {
  let s = u * 2.0 - 1.0;
  let t = v * 2.0 - 1.0;
  if (face == 0u) { return normalize(vec3f( 1.0, -t, -s)); }
  if (face == 1u) { return normalize(vec3f(-1.0, -t,  s)); }
  if (face == 2u) { return normalize(vec3f(   s,  1.0,  t)); }
  if (face == 3u) { return normalize(vec3f(   s, -1.0, -t)); }
  if (face == 4u) { return normalize(vec3f(   s, -t,  1.0)); }
  return normalize(vec3f(-s, -t, -1.0));
}

fn hash33_crater(cell: vec3f, salt: f32) -> vec3f {
  var p3 = fract(cell * vec3f(0.1031, 0.1030, 0.0973) + vec3f(salt * 0.137));
  p3 = p3 + dot(p3, p3.yxz + vec3f(33.33));
  return fract((p3.xxy + p3.yxx) * p3.zyx);
}

// Analytic 3D Worley crater octave returning vec4f(heightDelta, gradX, gradY, gradZ).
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

fn surface_height_for_profile(dir: vec3f, profile: i32, seed: f32) -> f32 {
  let s_off = vec3f(seed * 0.41, seed * 0.73, seed * 0.19);
  if (profile == 2) {
    // 6-octave warped tectonic Earth elevation for razor-sharp coastlines and alpine ridges.
    let warp = (sample_lut(dir * 0.18 + s_off).rg - vec2f(0.5)) * 0.36;
    let p = dir * 0.26 + s_off + vec3f(warp.x, warp.y * 0.6, warp.y);
    let cont = sample_lut(p).r;
    let mountain = sample_lut(dir * 0.72 + s_off * 1.4).b;
    let ridge = sample_lut(dir * 1.75 + s_off * 2.1).a;
    let coast_fine = sample_lut(dir * 3.45 + s_off * 2.7).r;
    let micro_crag = sample_lut(dir * 6.20 + s_off * 3.1).b;
    let sub_ridge = sample_lut(dir * 11.40 + s_off * 3.7).g;
    return clamp(
      cont * 0.66 + mountain * 0.16 + ridge * 0.08 + coast_fine * 0.05 + micro_crag * 0.03 + sub_ridge * 0.02,
      0.0,
      1.0,
    );
  }
  if (profile == 3 || profile == 8) {
    let low = sample_lut(dir * 0.26 + s_off).r;
    let crag = sample_lut(dir * 0.72 + s_off * 1.8).b;
    let grit = sample_lut(dir * 1.65 + s_off * 2.3).a;
    let fine_dust = sample_lut(dir * 4.40 + s_off * 2.9).g;
    return clamp(low * 0.50 + crag * 0.28 + grit * 0.15 + fine_dust * 0.07, 0.0, 1.0);
  }
  if (profile == 9 || profile == 12) {
    let base_h = sample_lut(dir * 0.25 + s_off).r;
    let crack = sample_lut(dir * 0.68 + s_off * 1.5).b;
    let micro = sample_lut(dir * 2.10 + s_off * 2.2).g;
    return clamp(base_h * 0.60 + crack * 0.30 + micro * 0.10, 0.0, 1.0);
  }
  if (profile == 10) {
    let a = sample_lut(dir * 0.35 + s_off).g;
    let b = sample_lut(dir * 0.95 + s_off * 1.4).a;
    let c = sample_lut(dir * 2.65 + s_off * 2.1).r;
    return clamp(a * 0.54 + b * 0.34 + c * 0.12, 0.0, 1.0);
  }
  return lut_fbm(dir * 1.8, seed);
}

@compute @workgroup_size(8, 8, 1)
fn cs_bake_planet_face(@builtin(global_invocation_id) gid: vec3u) {
  let size = u32(bake.seed_params.w + 0.5);
  if (gid.x >= size || gid.y >= size) {
    return;
  }

  let face = u32(bake.seed_params.y + 0.5);
  let slot = u32(bake.seed_params.z + 0.5);
  let layer = slot * 6u + face;
  let u = (f32(gid.x) + 0.5) / f32(size);
  let v = (f32(gid.y) + 0.5) / f32(size);
  let dir = cube_face_dir(face, u, v);

  let base_color = bake.base_color_profile.rgb;
  let profile = i32(bake.base_color_profile.w + 0.5);
  let seed = bake.seed_params.x;

  // Orthonormal surface basis on the unit sphere; central differences guarantee seam-free edges/poles.
  let pole = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(dir.y) > 0.94);
  let tangent = normalize(cross(pole, dir));
  let bitangent = cross(dir, tangent);

  let base_h = surface_height_for_profile(dir, profile, seed);
  let lut_a = sample_lut(dir * 0.45 + vec3f(seed * 0.31, seed * 0.67, seed * 0.13));
  let lut_hi = sample_lut(dir * 1.55 + vec3f(seed * 0.77, seed * 0.19, seed * 0.43));
  let lut_ultra = sample_lut(dir * 4.80 + vec3f(seed * 0.59, seed * 0.43, seed * 0.91));

  var lunar_maria = 0.0;
  if (profile == 8) {
    let ms = vec3f(seed * 0.53, seed * 0.29, seed * 0.71);
    let m_a = sample_lut(dir * 0.14 + ms).r;
    let m_b = sample_lut(dir * 0.29 + ms * 1.4).g;
    lunar_maria = smoothstep(0.46, 0.58, m_a * 0.68 + m_b * 0.32);
  }

  // 3-octave analytic Worley craters for silicate, Mars, and icy crust worlds.
  var crater_h = 0.0;
  var crater_grad = vec3f(0.0);
  if (profile == 3 || profile == 8 || profile == 9) {
    let c_sparse1 = select(0.44, 0.36, profile == 8);
    let c_freq1 = select(5.2, 4.4, profile == 8);
    let c1 = crater_field(dir, c_freq1, seed + 0.17, c_sparse1);

    let c_sparse2 = select(0.48, 0.50, profile == 8);
    let c_freq2 = select(12.5, 11.2, profile == 8);
    let c2 = crater_field(dir, c_freq2, seed * 1.9 + 2.71, c_sparse2);

    let c_sparse3 = select(0.54, 0.52, profile == 8);
    let c_freq3 = select(24.0, 25.5, profile == 8);
    let c3 = crater_field(dir, c_freq3, seed * 3.1 + 5.13, c_sparse3);

    crater_h = c1.x + c2.x * 0.46 + c3.x * 0.22;
    crater_grad = c1.yzw + c2.yzw * 0.46 + c3.yzw * 0.22;
    if (profile == 8) {
      let maria_suppress = 1.0 - lunar_maria * 0.85;
      crater_h = crater_h * maria_suppress;
      crater_grad = crater_grad * maria_suppress;
    }
  }

  var albedo = base_color;
  var aux_alpha = 0.85;
  var height_alpha = base_h;
  var bump_strength = 0.24;

  if (profile == 2) {
    // Earth continents, coastal shelves, biomes, mountain ranges, and polar ice caps.
    let sea_level = 0.515;
    let land_mask = smoothstep(sea_level - 0.015, sea_level + 0.018, base_h);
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
    let mountain_mask = smoothstep(0.32, 0.72, elev + (lut_hi.b - 0.5) * 0.22);
    land_col = mix(land_col, highland, mountain_mask * 0.75);
    let alpine_snow = smoothstep(0.68, 0.88, elev + abs(dir.y) * 0.24);
    land_col = mix(land_col, vec3f(0.86, 0.90, 0.94), alpine_snow);

    albedo = mix(ocean_col, land_col, land_mask);

    let cap_edge = 0.81 + 0.14 * (lut_a.r - 0.5) - 0.04 * land_mask;
    let polar_ice_mask = smoothstep(cap_edge, cap_edge + 0.06, abs(dir.y));
    let ice_col = mix(vec3f(0.72, 0.80, 0.89), vec3f(0.92, 0.95, 0.98), lut_hi.a);
    albedo = mix(albedo, ice_col, polar_ice_mask);

    aux_alpha = land_mask;
    height_alpha = elev * land_mask;
    bump_strength = 0.04 + 0.95 * land_mask * (0.35 + 0.65 * mountain_mask) * (1.0 - polar_ice_mask * 0.7);
  } else if (profile == 3) {
    // Mars: oxidized iron-ochre highlands, dark basaltic maria/canyons, craters, and polar ice cap.
    let basalt_mask = smoothstep(0.42, 0.62, lut_a.r + (lut_hi.b - 0.5) * 0.25);
    let ochre = mix(vec3f(0.56, 0.24, 0.11), vec3f(0.74, 0.38, 0.18), lut_hi.r + (lut_ultra.r - 0.5) * 0.14);
    let basalt = vec3f(0.22, 0.13, 0.09);
    albedo = mix(basalt, ochre, basalt_mask);
    albedo = albedo * (0.90 + 0.22 * clamp(crater_h + 0.5, 0.0, 1.0));
    let cap = smoothstep(0.87 + (lut_a.g - 0.5) * 0.08, 0.93, abs(dir.y));
    albedo = mix(albedo, vec3f(0.88, 0.86, 0.84), cap);
    aux_alpha = 0.94;
    height_alpha = clamp(base_h * 0.65 + (crater_h * 0.5 + 0.5) * 0.35, 0.0, 1.0);
    bump_strength = 0.42;
  } else if (profile == 8) {
    // Cratered silicate (Luna, Mercury, Callisto, Ceres, Charon).
    let moon_base = mix(base_color, vec3f(0.66, 0.66, 0.65), 0.48);
    let micro_grain = (lut_ultra.a - 0.5) * 0.16;
    let highland = moon_base * (0.76 + 0.42 * base_h + micro_grain * 0.75);
    let dark_maria = moon_base * (0.30 + micro_grain * 0.30);
    var color = mix(highland, dark_maria, lunar_maria * 0.90);
    let rim_bright = smoothstep(0.04, 0.24, crater_h);
    let ejecta_rays = smoothstep(0.56, 0.84, lut_hi.b) * smoothstep(0.02, 0.20, crater_h);
    let bowl_dark = smoothstep(-0.08, -0.45, crater_h);
    color = mix(color, color * 0.84, bowl_dark * 0.35);
    color = color + vec3f(0.11, 0.11, 0.108) * (rim_bright + ejecta_rays * 0.78);
    albedo = color;
    aux_alpha = lunar_maria;
    height_alpha = clamp(base_h * 0.45 + (crater_h * 0.5 + 0.5) * 0.55, 0.0, 1.0);
    bump_strength = mix(0.38, 0.16, lunar_maria);
  } else if (profile == 9) {
    // Cryo lineae (Europa, Enceladus, Triton): bright frost + 3-tier crisscrossing tectonic double ridges.
    let frost = mix(base_color * 0.78, vec3f(0.92, 0.95, 0.99), 0.35 + 0.55 * base_h);
    let warp_v = (lut_a.rg - vec2f(0.5)) * 0.06;
    let dp = dir + vec3f(warp_v.x, warp_v.y, -warp_v.x);
    let l1 = abs(sample_lut(dp * 0.52 + vec3f(seed * 0.47)).b - 0.5);
    let l2 = abs(sample_lut(dp * 0.96 + vec3f(seed * 0.91)).r - 0.5);
    let l3 = abs(sample_lut(dp * 2.15 + vec3f(seed * 0.29, seed * 0.83, seed * 0.17)).g - 0.5);
    let crack = smoothstep(0.055, 0.0, l1) * 0.72 + smoothstep(0.038, 0.0, l2) * 0.48 + smoothstep(0.026, 0.0, l3) * 0.30;
    let ridge_tint = mix(vec3f(0.46, 0.28, 0.20), vec3f(0.36, 0.48, 0.66), seed);
    albedo = mix(frost, ridge_tint, clamp(crack, 0.0, 0.85));
    albedo = albedo * (0.88 + 0.22 * clamp(crater_h + 0.5, 0.0, 1.0));
    aux_alpha = 0.58;
    height_alpha = clamp(base_h * 0.55 + clamp(crack, 0.0, 1.0) * 0.35 + (crater_h * 0.5 + 0.5) * 0.10, 0.0, 1.0);
    bump_strength = 0.46;
  } else if (profile == 10) {
    // Volcanic sulfur (Io): sulfur yellow, chartreuse, rust, SO2 frost, dark calderas & glowing vent mask.
    let sulfur = mix(vec3f(0.72, 0.64, 0.14), vec3f(0.88, 0.82, 0.34), smoothstep(0.30, 0.72, base_h));
    let rust = vec3f(0.62, 0.26, 0.08);
    let frost = vec3f(0.86, 0.88, 0.78);
    var color = mix(sulfur, rust, smoothstep(0.55, 0.78, lut_a.g) * 0.78);
    color = mix(color, frost, smoothstep(0.74, 0.88, lut_hi.r) * 0.55);
    let caldera_noise = sample_lut(dir * 0.85 + vec3f(seed * 0.71)).g;
    let caldera = smoothstep(0.72, 0.84, caldera_noise);
    color = mix(color, vec3f(0.06, 0.05, 0.04), caldera * 0.88);
    let lava_vents = clamp(smoothstep(0.81, 0.91, caldera_noise) * (0.45 + 0.55 * lut_hi.a), 0.0, 1.0);
    albedo = color;
    aux_alpha = lava_vents;
    height_alpha = clamp(base_h * 0.72 * (1.0 - caldera * 0.78), 0.0, 1.0);
    bump_strength = 0.34;
  } else if (profile == 12) {
    // Pluto tholin: creamy-white Tombaugh nitrogen-ice basin + reddish-brown Cthulhu tholin plains.
    let tholin = mix(vec3f(0.32, 0.14, 0.10), vec3f(0.56, 0.36, 0.26), lut_a.r);
    let heart_dir = normalize(vec3f(0.76, 0.12, 0.64));
    let heart_d = acos(clamp(dot(dir, heart_dir), -1.0, 1.0)) + (lut_a.b - 0.5) * 0.25;
    let nitrogen_basin = smoothstep(0.68, 0.34, heart_d);
    let frost_plains = smoothstep(0.64, 0.82, base_h);
    let poly_cells = 0.96 + 0.05 * smoothstep(0.3, 0.8, lut_ultra.b) * nitrogen_basin;
    albedo = mix(tholin, vec3f(0.86, 0.82, 0.76) * poly_cells, clamp(nitrogen_basin + frost_plains * 0.55, 0.0, 1.0));
    aux_alpha = 0.84;
    height_alpha = clamp(base_h * 0.70 * (1.0 - nitrogen_basin * 0.48) + 0.18 * (1.0 - nitrogen_basin), 0.0, 1.0);
    bump_strength = 0.38;
  } else {
    albedo = base_color * (0.65 + 0.60 * base_h);
  }

  // Optional macro-overlay seam (dormant when overlay_weight <= 0.001 → 100% compute-baked procedural).
  let overlay_w = clamp(bake.overlay_params.x, 0.0, 1.0);
  if (overlay_w > 0.001) {
    let uv = vec2f(atan2(dir.z, dir.x) / (2.0 * PI) + 0.5, 0.5 - asin(clamp(dir.y, -1.0, 1.0)) / PI);
    let macro_col = textureSampleLevel(macro_overlay_tex, macro_overlay_sampler, uv, 0.0).rgb;
    albedo = mix(albedo, macro_col * (0.85 + 0.30 * lut_ultra.r), overlay_w);
  }

  // Compute seam-free object-space normal via central differences + analytic crater gradient.
  var n_obj = dir;
  if (bump_strength > 0.01) {
    let eps = 0.0045;
    let h_tp = surface_height_for_profile(normalize(dir + tangent * eps), profile, seed);
    let h_tn = surface_height_for_profile(normalize(dir - tangent * eps), profile, seed);
    let h_bp = surface_height_for_profile(normalize(dir + bitangent * eps), profile, seed);
    let h_bn = surface_height_for_profile(normalize(dir - bitangent * eps), profile, seed);
    let lut_s_raw = vec2f((h_tp - h_tn) / (2.0 * eps), (h_bp - h_bn) / (2.0 * eps)) * bump_strength * 0.16;
    let lut_s_len = length(lut_s_raw);
    let lut_slope = select(lut_s_raw, lut_s_raw * (0.18 / lut_s_len), lut_s_len > 0.18);

    let grad_tan = crater_grad - dir * dot(crater_grad, dir);
    let crater_s_raw = vec2f(dot(grad_tan, tangent), dot(grad_tan, bitangent)) * 0.028;
    let crater_s_len = length(crater_s_raw);
    let crater_slope = select(crater_s_raw, crater_s_raw * (0.36 / crater_s_len), crater_s_len > 0.36);

    let total_s_raw = lut_slope + crater_slope;
    let total_s_len = length(total_s_raw);
    let total_slope = select(total_s_raw, total_s_raw * (0.40 / total_s_len), total_s_len > 0.40);
    n_obj = normalize(dir - tangent * total_slope.x - bitangent * total_slope.y);
  }

  textureStore(out_albedo, vec2i(gid.xy), layer, vec4f(clamp(albedo, vec3f(0.0), vec3f(1.0)), clamp(aux_alpha, 0.0, 1.0)));
  textureStore(out_normal, vec2i(gid.xy), layer, vec4f(clamp(n_obj * 0.5 + 0.5, vec3f(0.0), vec3f(1.0)), clamp(height_alpha, 0.0, 1.0)));
}

// ---- Mipmap Downsampler (2x2 box filter with tangent/object normal renormalization) ----------

struct MipParams {
  dst_size: u32,
  src_layer_base: u32,
  dst_layer_base: u32,
  is_normal: u32,
};

@group(0) @binding(0) var<uniform> mip_params: MipParams;
@group(0) @binding(1) var mip_src: texture_2d_array<f32>;
@group(0) @binding(2) var mip_dst: texture_storage_2d_array<rgba8unorm, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_downsample_cubemap(@builtin(global_invocation_id) gid: vec3u) {
  let dst_size = mip_params.dst_size;
  if (gid.x >= dst_size || gid.y >= dst_size || gid.z >= 6u) {
    return;
  }

  let sx = i32(gid.x * 2u);
  let sy = i32(gid.y * 2u);
  let src_layer = i32(mip_params.src_layer_base + gid.z);
  let dst_layer = i32(mip_params.dst_layer_base + gid.z);

  let c00 = textureLoad(mip_src, vec2i(sx,     sy),     src_layer, 0);
  let c10 = textureLoad(mip_src, vec2i(sx + 1, sy),     src_layer, 0);
  let c01 = textureLoad(mip_src, vec2i(sx,     sy + 1), src_layer, 0);
  let c11 = textureLoad(mip_src, vec2i(sx + 1, sy + 1), src_layer, 0);

  var avg = (c00 + c10 + c01 + c11) * 0.25;
  if (mip_params.is_normal == 1u) {
    let n = avg.rgb * 2.0 - vec3f(1.0);
    let len = length(n);
    let unit_n = select(vec3f(0.0, 0.0, 1.0), n / max(len, 1e-5), len > 1e-5);
    avg = vec4f(clamp(unit_n * 0.5 + 0.5, vec3f(0.0), vec3f(1.0)), avg.a);
  }

  textureStore(mip_dst, vec2i(gid.xy), dst_layer, clamp(avg, vec4f(0.0), vec4f(1.0)));
}
