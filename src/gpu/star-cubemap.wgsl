// Live compute 1024^2 x 6 magnetic-LIC chromosphere cubemap + 512^2 x 6 tangent field cubemap.
//
// Evaluates the real 3D dipole magnetic field of up to 12 live active regions (merging poles,
// shear flares, active-region plage, jagged braided sunspot umbra/penumbra, neutral-line
// filaments + global quiet-sun filaments) and synthesizes crisp hairline chromospheric fibrils
// and magnetic rosettes via 9-tap Line Integral Convolution.

struct ActiveRegionGpu {
  pole_a: vec4f,      // xyz: +pole unit dir, w: fluxStrength
  pole_b: vec4f,      // xyz: -pole unit dir, w: spotRadiusRad
  arch_params: vec4f, // x: archHeight, y: archTwist, z: eruptionPhase, w: flareIntensity
  sheet_axis: vec4f,  // xyz: neutral tangent, w: filamentDensity
};

struct StarActivityUniform {
  meta0: vec4f, // x: regionCount, y: tempK, z: activityTimeS, w: seed
  meta1: vec4f, // x: spiculeHeight, y: coronaScale, z: flareGlobal, w: eruptionCount
  meta2: vec4f, // x: granuleFreq, y: convectionContrast, z: spotSuppression, w: limbSoftness
  meta3: vec4f, // x: windStyle, y: prominenceMode, z: oblateness, w: displayRadiusScale
  regions: array<ActiveRegionGpu, 12>,
};

struct StarBakeMeta {
  // x: faceIndex (0..5), y: surfaceSize, z: fieldSize, w: passFlag
  face_sizes: vec4f,
};

@group(0) @binding(0) var<uniform> bake_meta: StarBakeMeta;
@group(0) @binding(1) var<uniform> activity: StarActivityUniform;
@group(0) @binding(2) var out_surface: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(3) var out_field: texture_storage_2d_array<rgba16float, write>;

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

fn star_hash3(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q = q + dot(q, q.yxz + 33.33);
  return fract((q.x + q.y) * q.z);
}

fn star_vnoise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec3f(3.0) - 2.0 * f);

  let n000 = star_hash3(i + vec3f(0.0, 0.0, 0.0));
  let n100 = star_hash3(i + vec3f(1.0, 0.0, 0.0));
  let n010 = star_hash3(i + vec3f(0.0, 1.0, 0.0));
  let n110 = star_hash3(i + vec3f(1.0, 1.0, 0.0));
  let n001 = star_hash3(i + vec3f(0.0, 0.0, 1.0));
  let n101 = star_hash3(i + vec3f(1.0, 0.0, 1.0));
  let n011 = star_hash3(i + vec3f(0.0, 1.0, 1.0));
  let n111 = star_hash3(i + vec3f(1.0, 1.0, 1.0));

  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  let nxy0 = mix(nx00, nx10, u.y);
  let nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
}

fn star_fbm2(p: vec3f) -> f32 {
  return star_vnoise3(p) * 0.65 + star_vnoise3(p * 2.13 + vec3f(11.3, 5.7, 19.1)) * 0.35;
}

fn eval_spot_pole(
  n: vec3f,
  pole: vec3f,
  radius_rad: f32,
  flux: f32,
  seed_off: vec3f,
) -> vec3f {
  let dot_p = clamp(dot(n, pole), -1.0, 1.0);
  if (dot_p < 0.85 || flux <= 0.02 || radius_rad <= 0.004) {
    return vec3f(0.0);
  }
  let ang_d = acos(dot_p);
  if (ang_d > radius_rad * 2.3) {
    return vec3f(0.0);
  }

  // Jagged fragmented sunspot umbra + light bridge + radial filamented penumbra + smooth 16-bit Wilson-depression bowl
  let local_off = n - pole * dot_p;
  let rel_dir = select(vec3f(1.0, 0.0, 0.0), normalize(local_off), dot(local_off, local_off) > 1e-8);
  let up_ref = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(pole.y) < 0.9);
  let t1 = normalize(cross(up_ref, pole));
  let t2 = cross(pole, t1);
  let az = atan2(dot(rel_dir, t2), dot(rel_dir, t1));

  let macro_warp = (star_fbm2(n * 44.0 + seed_off) - 0.5) * radius_rad;
  let warp = macro_warp * 0.58;
  // Strongly radial penumbral spokes fanning outward from the umbra rim
  let spoke_dir = vec3f(cos(az * 14.0), sin(az * 14.0), cos(az * 23.0)) * 0.65 + rel_dir * 4.2;
  let pen_spokes = star_vnoise3(spoke_dir * 3.8 + n * 48.0 + seed_off);

  let r_eff = max(0.0, ang_d + warp);
  let umbra_r = radius_rad * 0.44;
  let pen_r = radius_rad * 1.18;
  let flux_env = clamp(0.65 + 0.42 * flux, 0.0, 1.0);

  // Subtle plasma light bridge splitting strong umbrae
  let bridge_coord = dot(local_off, t1) + (star_vnoise3(n * 85.0 + seed_off) - 0.5) * umbra_r * 0.45;
  let light_bridge = exp(-pow(bridge_coord / max(umbra_r * 0.14, 1e-4), 2.0))
    * smoothstep(0.62, 1.05, flux);

  let umbra = smoothstep(umbra_r * 1.12, umbra_r * 0.48, r_eff)
    * clamp(0.65 + 0.45 * flux, 0.0, 1.0)
    * (1.0 - light_bridge * 0.78);
  let penumbra = smoothstep(pen_r * 1.12, umbra_r * 0.78, r_eff)
    * (1.0 - umbra)
    * (0.38 + 0.62 * pen_spokes)
    * clamp(0.65 + 0.40 * flux, 0.0, 1.0);

  // Smooth concave Wilson-depression profile in 16-bit float (0 = photosphere floor, 0..0.55 = penumbral wall, 0.55..1 = deep umbra)
  let r_cav = max(0.0, ang_d + macro_warp * 0.20);
  let pen_bowl = smoothstep(pen_r * 1.16, umbra_r * 0.72, r_cav) * 0.55;
  let umbra_bowl = smoothstep(umbra_r * 1.16, umbra_r * 0.14, r_cav) * 0.45 * (1.0 - light_bridge * 0.55);
  let cavity_depth = clamp((pen_bowl + umbra_bowl) * flux_env, 0.0, 1.0);

  return vec3f(umbra, penumbra, cavity_depth);
}

@compute @workgroup_size(16, 16, 1)
fn cs_bake_star_surface(@builtin(global_invocation_id) gid: vec3u) {
  let size = u32(bake_meta.face_sizes.y);
  if (gid.x >= size || gid.y >= size) {
    return;
  }

  let face = u32(bake_meta.face_sizes.x);
  let inv_size = 1.0 / f32(size);
  let u = (f32(gid.x) + 0.5) * inv_size;
  let v = (f32(gid.y) + 0.5) * inv_size;
  let n = cube_face_dir(face, u, v);

  let seed = activity.meta0.w;
  let temp_k = max(activity.meta0.y, 1800.0);
  // Activity time arrives in physical simulation seconds; convert to solar days for quiet-sun drift.
  let phys_days = (activity.meta0.z / 86400.0) % 1024.0;
  let seed_off = vec3f(seed * 13.7, seed * 29.3, seed * 47.1);

  // Supergranulation & crisp swirling ambient chromospheric magnetic field (solar wheat-field carpet).
  let eq_shear = cross(vec3f(0.0, 1.0, 0.0), n);
  let super_curl_a = star_vnoise3(n * 14.5 + seed_off + vec3f(phys_days * 0.025, 0.0, 0.0)) - 0.5;
  let super_curl_b = star_vnoise3(n * 29.5 - seed_off + vec3f(0.0, phys_days * 0.032, 0.0)) - 0.5;
  let lat_vec = normalize(cross(eq_shear, n) + vec3f(1e-5));
  var b_vec = eq_shear * (0.08 + 0.42 * super_curl_a) + lat_vec * (0.40 * super_curl_b);

  var umbra_max = 0.0;
  var pen_max = 0.0;
  var cavity_max = 0.0;
  var plage_acc = 0.0;
  var filament_acc = 0.0;
  var active_mag = 0.0;

  let count = min(i32(round(activity.meta0.x)), 12);
  let morph_spot_suppress = clamp(activity.meta2.z, 0.0, 1.0);
  let hot_spot_atten = (1.0 - clamp((temp_k - 6800.0) / 5500.0, 0.0, 0.80)) * (1.0 - morph_spot_suppress);
  let filament_keep = 1.0 - morph_spot_suppress;

  for (var i = 0; i < count; i = i + 1) {
    let reg = activity.regions[i];
    let flux = reg.pole_a.w;
    if (flux <= 0.015) {
      continue;
    }

    let p_a = reg.pole_a.xyz;
    let p_b = reg.pole_b.xyz;
    let spot_r = reg.pole_b.w;
    let flare = reg.arch_params.w;
    let twist = reg.arch_params.y;
    let fil_den = reg.sheet_axis.w;

    // 3D dipole magnetic vector between +pole and -pole, plus helical twist.
    let r_a = n - p_a;
    let r_b = n - p_b;
    let d2_a = dot(r_a, r_a) + 0.0028;
    let d2_b = dot(r_b, r_b) + 0.0028;
    let d3_a = d2_a * sqrt(d2_a);
    let d3_b = d2_b * sqrt(d2_b);
    let b_dip = (r_a / d3_a - r_b / d3_b) * (0.022 * flux);
    let mid_dir = normalize(p_a + p_b + vec3f(1e-5));
    let b_helical = b_dip + cross(mid_dir, b_dip) * (twist * 0.28);
    b_vec = b_vec + b_helical;

    // Spot umbra, penumbra & Wilson-depression cavity depth (plus satellite magnetic pores)
    let sp_a = eval_spot_pole(n, p_a, spot_r, flux * hot_spot_atten, seed_off + vec3f(f32(i) * 3.1));
    let sp_b = eval_spot_pole(n, p_b, spot_r * 0.85, flux * 0.90 * hot_spot_atten, seed_off + vec3f(f32(i) * 7.7));
    let sp_c = eval_spot_pole(n, normalize(mix(p_a, mid_dir, 0.38)), spot_r * 0.42, flux * 0.78 * hot_spot_atten, seed_off + vec3f(f32(i) * 11.9));
    umbra_max = max(umbra_max, max(sp_a.x, max(sp_b.x, sp_c.x)));
    pen_max = max(pen_max, max(sp_a.y, max(sp_b.y, sp_c.y)));
    cavity_max = max(cavity_max, max(sp_a.z, max(sp_b.z, sp_c.z)));

    // Active-region plage & flaring ribbon around the bipole corridor (masked off umbra cores)
    let mid_d2 = dot(n - mid_dir, n - mid_dir);
    if (mid_d2 < 0.28) {
      let sep_raw = p_b - p_a;
      let sep_perp = sep_raw - mid_dir * dot(sep_raw, mid_dir);
      let sep_dir = select(vec3f(1.0, 0.0, 0.0), normalize(sep_perp), dot(sep_perp, sep_perp) > 1e-6);
      let tan_dir = reg.sheet_axis.xyz;
      let u_sep = dot(n, sep_dir);
      let v_tan = dot(n, tan_dir);

      let belt_env = exp(-mid_d2 / 0.014) * flux;
      let domain_warp = (star_fbm2(n * 24.0 + seed_off + vec3f(f32(i) * 4.1)) - 0.5) * 0.032;
      let plage_cells = pow(smoothstep(0.42, 0.88, star_fbm2(n * 54.0 + seed_off + vec3f(domain_warp * 12.0))), 1.55);
      let s_curve = u_sep + domain_warp - 0.028 * sin(v_tan * 22.0 + twist * 1.4);
      let flare_ribbon = exp(-(s_curve * s_curve) / 0.00028)
        * exp(-(v_tan * v_tan) / 0.012)
        * smoothstep(0.32, 0.78, star_vnoise3(n * 92.0 + seed_off))
        * (0.35 + 1.05 * flare);
      plage_acc = plage_acc + belt_env * plage_cells * (0.42 + 0.65 * flare) + flare_ribbon * 1.15;
      active_mag = active_mag + belt_env;

      // Crisp meandering neutral-line chromospheric absorption filament + lateral barbs & filament channel
      if (fil_den > 0.08 && filament_keep > 0.02) {
        let f_warp = (star_fbm2(n * 24.0 + seed_off + vec3f(f32(i) * 5.3)) - 0.5) * 0.048
          + (star_vnoise3(n * 72.0 + seed_off) - 0.5) * 0.012;
        let u_fil = u_sep + f_warp;
        let fil_spine = exp(-(u_fil * u_fil) / 0.00014) * exp(-(v_tan * v_tan) / 0.062);
        let u_fil2 = u_fil + 0.008 * sin(v_tan * 28.0 + twist);
        let fil_braid = exp(-(u_fil2 * u_fil2) / 0.00011) * exp(-(v_tan * v_tan) / 0.050) * 0.72;
        let barb_side = select(-9.0, 9.0, u_fil >= 0.0);
        let fil_barbs = smoothstep(0.32, 0.78, star_vnoise3(n * 68.0 + tan_dir * 16.0 + sep_dir * barb_side + seed_off * 0.7));
        let fil_halo = exp(-(u_fil * u_fil) / 0.00075) * exp(-(v_tan * v_tan) / 0.064) * fil_barbs * 0.46;
        let fil_val = max(max(fil_spine, fil_braid), fil_halo) * (0.58 + 0.42 * fil_barbs) * clamp(fil_den, 0.0, 1.4) * filament_keep;
        filament_acc = max(filament_acc, fil_val);
        let fil_chan = smoothstep(0.08, 0.52, fil_val);
        b_vec = b_vec + tan_dir * (fil_chan * 0.045 * select(-1.0, 1.0, v_tan >= 0.0));
      }
    }
  }

  // Quiet-sun crisp dark meandering filaments along global polarity inversion ridges
  let lat_band = smoothstep(0.06, 0.20, abs(n.y)) * smoothstep(0.74, 0.44, abs(n.y));
  if (lat_band > 0.01 && filament_keep > 0.02) {
    let q_drift = vec3f(phys_days * 0.012, 0.0, -phys_days * 0.009);
    let q_field = star_fbm2(n * 3.9 + seed_off * 0.37 + q_drift)
      + (star_vnoise3(n * 32.0 + seed_off) - 0.5) * 0.055;
    let q_ridge = exp(-pow((q_field - 0.50) / 0.0078, 2.0));
    let q_barbs = smoothstep(0.32, 0.78, star_vnoise3(n * 84.0 - seed_off * 0.4));
    let q_len = smoothstep(0.40, 0.72, star_vnoise3(n * 2.2 - seed_off * 0.5));
    filament_acc = max(filament_acc, q_ridge * q_len * (0.65 + 0.35 * q_barbs) * lat_band * filament_keep);
  }

  // Project magnetic vector onto tangent plane of unit sphere
  let b_perp = b_vec - n * dot(b_vec, n);
  let b_len = length(b_perp);
  let b_tan = select(eq_shear, b_perp / max(b_len, 1e-6), b_len > 1e-6);
  let b_strength = clamp(b_len * 0.55 + active_mag * 0.45, 0.0, 1.0);

  // 9-tap high-frequency Line Integral Convolution along `b_tan` for crisp swirling H-alpha fibrils
  var lic_coarse = 0.0;
  var lic_hair = 0.0;
  var w_sum = 0.0;
  let tap_step = 0.0011;
  for (var k = -4; k <= 4; k = k + 1) {
    let p_tap = normalize(n + b_tan * (f32(k) * tap_step));
    let w_tap = 1.0 - abs(f32(k)) * 0.11;
    lic_coarse = lic_coarse + star_vnoise3(p_tap * 132.0 + seed_off) * w_tap;
    lic_hair = lic_hair + star_vnoise3(p_tap * 280.0 + seed_off * 1.37) * w_tap;
    w_sum = w_sum + w_tap;
  }
  let inv_w = 1.0 / max(w_sum, 1e-4);
  let f_coarse = clamp(0.5 + (lic_coarse * inv_w - 0.5) * 2.55, 0.0, 1.0);
  let f_hair = clamp(0.5 + (lic_hair * inv_w - 0.5) * 2.75, 0.0, 1.0);

  // High-frequency chromospheric spicule rosette carpet & dark inter-fibril lanes
  let super_raw = star_vnoise3(n * 28.0 + seed_off);
  let net_boundary = pow(1.0 - abs(2.0 * super_raw - 1.0), 2.8);
  let rosette_pits = smoothstep(0.22, 0.78, star_vnoise3(n * 192.0 - seed_off * 0.8));
  let gran_micro = star_vnoise3(n * 380.0 + seed_off * 1.9);

  let fibril_raw = f_coarse * 0.36 + f_hair * 0.42 + rosette_pits * 0.12 + gran_micro * 0.10;
  let fibril_crisp = smoothstep(0.18, 0.82, fibril_raw);

  let umbra_keep = 1.0 - clamp(umbra_max * 0.96, 0.0, 0.96);
  let pen_keep = 1.0 - clamp(pen_max * 0.58, 0.0, 0.62);
  var surf_r = mix(0.15, 0.92, fibril_crisp) + net_boundary * 0.16 * umbra_keep;
  surf_r = max(0.012, surf_r * pen_keep * umbra_keep);

  let spot_suppress = 1.0 - smoothstep(0.08, 0.42, umbra_max + pen_max * 0.35);
  let surf_g = clamp(plage_acc * (0.40 + 0.60 * fibril_crisp) * spot_suppress * (1.0 - 0.85 * morph_spot_suppress), 0.0, 1.8);
  let surf_b = clamp(filament_acc * spot_suppress * filament_keep, 0.0, 1.0);

  textureStore(
    out_surface,
    vec2i(gid.xy),
    i32(face),
    vec4f(clamp(surf_r, 0.0, 1.0), surf_g, surf_b, b_strength),
  );

  // Downsampled 512^2 tangent flow + 16-bit Wilson-depression cavity depth
  if ((gid.x & 1u) == 0u && (gid.y & 1u) == 0u) {
    let f_xy = vec2i(gid.xy >> vec2u(1u));
    textureStore(
      out_field,
      f_xy,
      i32(face),
      vec4f(clamp(b_tan * 0.5 + vec3f(0.5), vec3f(0.0), vec3f(1.0)), clamp(cavity_max, 0.0, 1.0)),
    );
  }
}

struct StarMipParams {
  dst_size: u32,
  src_layer_base: u32,
  layer_count: u32,
  is_tangent: u32,
};

@group(0) @binding(0) var<uniform> mip_params: StarMipParams;
@group(0) @binding(1) var mip_src: texture_2d_array<f32>;
@group(0) @binding(2) var mip_dst: texture_storage_2d_array<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_downsample_star_mip(@builtin(global_invocation_id) gid: vec3u) {
  let dst_size = mip_params.dst_size;
  if (gid.x >= dst_size || gid.y >= dst_size || gid.z >= mip_params.layer_count) {
    return;
  }

  let sx = i32(gid.x * 2u);
  let sy = i32(gid.y * 2u);
  let src_layer = i32(mip_params.src_layer_base + gid.z);
  let dst_layer = i32(gid.z);

  let c00 = textureLoad(mip_src, vec2i(sx,     sy),     src_layer, 0);
  let c10 = textureLoad(mip_src, vec2i(sx + 1, sy),     src_layer, 0);
  let c01 = textureLoad(mip_src, vec2i(sx,     sy + 1), src_layer, 0);
  let c11 = textureLoad(mip_src, vec2i(sx + 1, sy + 1), src_layer, 0);

  let avg = (c00 + c10 + c01 + c11) * 0.25;
  textureStore(mip_dst, vec2i(gid.xy), dst_layer, clamp(avg, vec4f(0.0), vec4f(4.0)));
}
