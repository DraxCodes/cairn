// GPU compute baker synthesizing an asymmetric 128^3 physical [dust, gas, light, rim] volume
// and matching 128^3 spectral tint + bounce volume from any procedural nebula descriptor.
// Runs once on focal nebula arrival (<2 ms on desktop GPU) so procedural nebulae inherit the
// full self-shadowed, rim-lit, 4-octave micro-eroded, occupancy-skipped volumetric pipeline.

struct ProcBakeParams {
  // x: subkind, y: salt, z: cavity, w: gas_density
  meta_a: vec4f,
  // x: dust_density, y: noise_scale, z: warp_strength, w: radius_ly
  meta_b: vec4f,
  // rgb: inner/core emission tint
  color_a: vec4f,
  // rgb: mid/wall ionization tint
  color_b: vec4f,
  // rgb: outer dust / cool veil tint
  color_c: vec4f,
  // xyz: vol_box half-extents in R, w: unused
  vol_box: vec4f,
  // xyz: normalized primary starlight direction in baked local space, w: unused
  light_dir: vec4f,
};

@group(0) @binding(0) var<uniform> pb: ProcBakeParams;
@group(0) @binding(1) var noise_lut: texture_3d<f32>;
@group(0) @binding(2) var noise_sampler: sampler;
@group(0) @binding(3) var out_phys: texture_storage_3d<rgba8unorm, write>;
@group(0) @binding(4) var out_tint: texture_storage_3d<rgba8unorm, write>;

fn sample_lut_p(p: vec3f, salt: f32) -> vec4f {
  let s_off = vec3f(salt * 0.173, salt * 0.317, salt * 0.491);
  return textureSampleLevel(noise_lut, noise_sampler, p * 0.44 + s_off, 0.0);
}

fn rot_y(p: vec3f, a: f32) -> vec3f {
  let c = cos(a);
  let s = sin(a);
  return vec3f(p.x * c - p.z * s, p.y, p.x * s + p.z * c);
}

struct ProcField {
  dust: f32,
  gas: f32,
  tint: vec3f,
};

fn eval_proc_field(p_l: vec3f) -> ProcField {
  let subkind = i32(round(pb.meta_a.x));
  let salt = pb.meta_a.y;
  let cavity = clamp(pb.meta_a.z, 0.05, 0.65);
  let gas_dens = max(pb.meta_a.w, 0.25);
  let dust_dens = max(pb.meta_b.x, 0.20);
  let n_scale = clamp(pb.meta_b.y, 1.0, 5.0);
  let warp_k = clamp(pb.meta_b.z, 0.1, 1.8);
  let vol_box = max(pb.vol_box.xyz, vec3f(0.5));

  let p_rot = rot_y(p_l, fract(salt * 0.63) * 6.28318);
  let q_box = p_l / vol_box;
  let r_box = max(abs(q_box.x), max(abs(q_box.y), abs(q_box.z)));
  let r_sph = length(q_box);

  let n0 = sample_lut_p(p_rot * (0.42 * n_scale), salt + 3.1);
  let n1 = sample_lut_p(p_rot * (1.05 * n_scale) + (n0.rgb - vec3f(0.5)) * 0.55, salt + 19.7);
  let n2 = sample_lut_p(p_rot * (2.35 * n_scale) + (n1.rgb - vec3f(0.5)) * 0.38, salt + 47.3);

  let warp = (n0.rgb - vec3f(0.5)) * (0.38 * warp_k) + (n1.rgb - vec3f(0.5)) * (0.16 * warp_k);
  let q = p_rot + warp;

  let env_noise = (n0.r - 0.5) * 0.28 + (n1.g - 0.5) * 0.16;
  let env = smoothstep(0.93, 0.52, r_sph + env_noise) * smoothstep(0.97, 0.78, r_box);
  if (env <= 0.002) {
    return ProcField(0.0, 0.0, pb.color_b.rgb);
  }

  let billow = n0.g * 0.46 + n1.g * 0.36 + n2.a * 0.18;
  let fil = n0.b * 0.44 + n1.b * 0.38 + n2.b * 0.18;
  let fil_sharp = pow(smoothstep(0.36, 0.88, fil), 2.05);
  let ridg = pow(1.0 - abs(2.0 * n1.r - 1.0), 1.8);

  var dust = 0.0;
  var gas = 0.0;
  var tint = pb.color_b.rgb;

  // Asymmetric 3-lobe cosmic amphitheater + curved shoreline + central ionization bay
  let l0 = length((q - vec3f(0.38, 0.22, -0.16)) * vec3f(0.85, 1.05, 0.92));
  let l1 = length((q + vec3f(0.44, 0.10, 0.20)) * vec3f(0.92, 0.88, 1.02));
  let l2 = length((q - vec3f(-0.10, -0.46, -0.24)) * vec3f(0.80, 1.15, 0.90));
  let lobe_f = max(exp(-l0 * l0 * 2.2), max(exp(-l1 * l1 * 2.1), exp(-l2 * l2 * 2.3)));

  let cav_d = length(q * vec3f(1.12, 0.95, 1.08));
  let bay_cut = smoothstep(cavity * 0.38, cavity * 1.55 + 0.22, cav_d);

  if (subkind == 2 || subkind == 10) {
    // Planetary / Ring / Helix / Cat's Eye: nested triaxial shells + radial knots + open core
    let r_shell = length(q * vec3f(1.02, 0.88, 1.02));
    let shell_a = exp(-pow((r_shell - 0.44) / 0.13, 2.0));
    let shell_b = exp(-pow((r_shell - 0.76) / 0.17, 2.0)) * 0.78;
    let knot = smoothstep(0.42, 0.84, fil * 0.6 + billow * 0.4);
    let inner_haze = exp(-pow(r_shell / 0.42, 2.0)) * (0.28 + 0.42 * fil) * (1.0 - smoothstep(0.0, 0.45, cavity));
    gas = (shell_a * (0.48 + 0.78 * knot) + shell_b * (0.35 + 0.85 * fil_sharp) + inner_haze) * gas_dens * 0.84;
    dust = exp(-pow((r_shell - 0.60) / 0.11, 2.0)) * pow(smoothstep(0.50, 0.88, billow), 1.55) * dust_dens * 0.56;
    let core_t = smoothstep(0.76, 0.24, r_shell);
    let mid_t = smoothstep(0.45, 0.85, r_shell);
    let gas_t = mix(mix(pb.color_b.rgb, pb.color_a.rgb, core_t), pb.color_c.rgb, mid_t * 0.38);
    let dust_t = mix(pb.color_c.rgb * 0.14, vec3f(0.032, 0.018, 0.015), 0.72);
    tint = mix(gas_t, dust_t, clamp(dust * 1.5, 0.0, 1.0));
  } else if (subkind == 3) {
    // Bipolar: sweeping hourglass lobes arching out along +/-Y + dense charcoal equatorial torus
    let cone_r = length(q.xz) / max(abs(q.y) * 0.78 + 0.16, 0.16);
    let wall = exp(-pow((cone_r - 0.74) / 0.30, 2.0)) * smoothstep(1.65, 0.24, abs(q.y));
    let torus = exp(-pow(q.y / 0.20, 2.0)) * exp(-pow((length(q.xz) - 0.36) / 0.26, 2.0));
    gas = wall * (0.38 + 0.90 * fil_sharp) * gas_dens * 0.92;
    dust = torus * smoothstep(0.24, 0.78, billow) * dust_dens * 1.12;
    let eq_t = smoothstep(0.50, 0.08, abs(q.y));
    let gas_t = mix(pb.color_b.rgb, pb.color_a.rgb, eq_t);
    let dust_t = mix(pb.color_c.rgb * 0.14, vec3f(0.032, 0.018, 0.015), 0.75);
    tint = mix(gas_t, dust_t, clamp(dust * 1.4, 0.0, 1.0));
  } else if (subkind == 4 || subkind == 6) {
    // Filament / Veil / Crab: thin high-contrast macro shock ribbons separated by pitch-black starry voids
    let sheet_a = smoothstep(0.76, 0.97, 1.0 - abs(2.0 * n0.b - 1.0));
    let sheet_b = smoothstep(0.78, 0.97, 1.0 - abs(2.0 * n1.r - 1.0));
    let ribbon = pow(max(sheet_a, sheet_b * 0.85), 2.2);
    let macro_void = smoothstep(0.44, 0.76, n0.g * 0.65 + n0.r * 0.35);
    let r_crab = length(q);
    let shell_env = exp(-pow((r_sph - 0.64) / 0.085, 2.0));
    let pulsar_wind = select(0.0, exp(-r_crab * r_crab * 4.5) * smoothstep(0.38, 0.80, n0.b) * 0.28, subkind == 6);
    let web_gas = shell_env * ribbon * macro_void * gas_dens * 1.15;
    gas = web_gas + pulsar_wind * gas_dens;
    dust = shell_env * pow(smoothstep(0.68, 0.92, billow), 2.0) * dust_dens * 0.35;
    let web_col = mix(pb.color_c.rgb, pb.color_b.rgb, clamp(sheet_a * 1.2, 0.0, 1.0));
    let synch_t = clamp(pulsar_wind / max(gas, 1e-4), 0.0, 1.0);
    tint = mix(web_col, pb.color_a.rgb, synch_t);
  } else if (subkind == 9) {
    // Rosette: wind-carved hollow wreath + open turquoise central cavity + inward dark trunks
    let r_ring = length(q * vec3f(0.95, 1.02, 0.95));
    let wreath = exp(-pow((r_ring - 0.66) / 0.22, 2.0)) * (0.42 + 0.78 * fil_sharp);
    let cav_core = exp(-pow(r_ring / 0.36, 2.0)) * (0.20 + 0.35 * n0.b);
    let inner_wall = exp(-pow((r_ring - 0.46) / 0.14, 2.0)) * pow(smoothstep(0.42, 0.84, ridg * 0.6 + billow * 0.4), 1.6);
    gas = (wreath + cav_core) * gas_dens * 0.90;
    dust = inner_wall * dust_dens * 1.08;
    let ion_t = smoothstep(0.75, 0.28, r_ring);
    let gas_t = mix(pb.color_b.rgb, pb.color_a.rgb, ion_t);
    let dust_t = mix(pb.color_c.rgb * 0.14, vec3f(0.032, 0.018, 0.015), 0.74);
    tint = mix(gas_t, dust_t, clamp(dust * 1.4, 0.0, 1.0));
  } else if (subkind == 1 || subkind == 8) {
    // Pillars / Hand-of-God: 3 craggy dark dust columns erupting from smoky base against forward-arching canyon wall
    let wave_y = clamp((q.y + 0.15) / 1.75, 0.0, 1.0);
    let z_arch = -0.45 + 0.95 * pow(wave_y, 1.25) + (n0.b - 0.5) * 0.22;
    let arch_band = exp(-pow((q.z - z_arch) / 0.50, 2.0)) * smoothstep(-0.35, 0.15, q.y);
    let p_a = length((q.xz - vec2f(-0.34, 0.06)) * vec2f(1.0, 1.05)) - mix(0.24, 0.08, smoothstep(-0.85, 0.68, q.y));
    let p_b = length((q.xz - vec2f(0.05, -0.05)) * vec2f(1.05, 1.0)) - mix(0.20, 0.06, smoothstep(-0.85, 0.50, q.y));
    let p_c = length((q.xz - vec2f(0.40, 0.12)) * vec2f(1.0, 1.0)) - mix(0.18, 0.05, smoothstep(-0.85, 0.30, q.y));
    let col_sd = min(p_a, min(p_b, p_c)) + (0.5 - billow) * 0.14 + (0.5 - fil) * 0.08;
    let columns = smoothstep(0.04, -0.08, col_sd) * smoothstep(-1.15, -0.55, q.y) * smoothstep(0.82, 0.45, q.y);
    let base_ocean = smoothstep(-0.22, -0.55, q.y) * smoothstep(-1.75, -0.85, q.y) * (0.45 + 0.55 * billow);
    dust = max(columns, base_ocean * 0.85) * dust_dens * 1.12;
    let rim_glow = exp(-pow(col_sd / 0.09, 2.0)) * smoothstep(-0.35, 0.45, q.y) * 0.85;
    gas = (arch_band * lobe_f * bay_cut * (0.34 + 0.92 * fil_sharp) + rim_glow) * gas_dens * 0.86;
    let dust_t = mix(pb.color_c.rgb * 0.14, vec3f(0.032, 0.018, 0.015), 0.72);
    let gas_t = mix(pb.color_b.rgb, pb.color_a.rgb, smoothstep(0.90, 0.18, cav_d) * 0.85);
    tint = mix(gas_t, dust_t, clamp(dust * 1.4, 0.0, 1.0));
  } else if (subkind == 11) {
    // Witch-Head: ghostly backlit icy-blue reflection ribbons curling forward with dark starry canyons
    let wave_y = clamp((q.y + 0.45) / 2.0, 0.0, 1.0);
    let z_veil = -0.35 + 0.92 * pow(wave_y, 1.2) + (n0.r - 0.5) * 0.26;
    let veil_shell = exp(-pow((q.z - z_veil) / 0.34, 2.0));
    let wisp_fil = pow(smoothstep(0.42, 0.90, ridg * 0.52 + fil * 0.48), 1.85);
    let dark_canyon = smoothstep(0.32, 0.72, n0.g * 0.6 + n1.g * 0.4);
    gas = veil_shell * lobe_f * bay_cut * wisp_fil * dark_canyon * gas_dens * 0.78;
    dust = veil_shell * exp(-pow((q.z - (z_veil - 0.18)) / 0.26, 2.0)) * pow(smoothstep(0.44, 0.84, billow), 1.5) * dust_dens * 0.92;
    let crest_t = clamp(wisp_fil * 1.15, 0.0, 1.0);
    let dark_t = mix(pb.color_c.rgb * 0.35, vec3f(0.025, 0.035, 0.06), 0.55);
    tint = mix(dark_t, mix(pb.color_b.rgb, pb.color_a.rgb, crest_t), clamp(gas * 2.2, 0.0, 1.0));
  } else {
    // Diffuse / Reflection / Procedural Horsehead:
    // Forward-arching cosmic wave originating behind (-Z -> +Z) + open sky bays + smoky umber ocean
    let shoreline = -0.14 + 0.18 * sin(q.x * 1.8 + salt) + 0.12 * cos(q.z * 2.0 - salt * 0.5) + (n0.r - 0.5) * 0.18;
    let ridge_dy = q.y - shoreline;
    let wave_y = clamp((ridge_dy + 0.20) / 1.85, 0.0, 1.0);
    let z_wave = -0.45 + 1.00 * pow(wave_y, 1.25) - 0.14 * smoothstep(0.82, 1.0, wave_y) + (n0.b - 0.5) * 0.24;
    let wave_shell = exp(-pow((q.z - z_wave) / 0.48, 2.0)) + 0.55 * exp(-pow((q.z - (z_wave - 0.48)) / 0.54, 2.0));
    let wall_emit = smoothstep(-0.08, 0.22, ridge_dy) * wave_shell * lobe_f * bay_cut * (0.26 + 0.98 * fil_sharp);
    let crest = exp(-pow((ridge_dy - 0.04) / 0.085, 2.0)) * smoothstep(1.28, 0.22, length(q.xz)) * (0.48 + 0.68 * billow);
    let dust_cliff =
      smoothstep(0.08, -0.20, ridge_dy) *
      smoothstep(-1.68 - (n0.r - 0.5) * 0.35, -0.45, ridge_dy) *
      pow(smoothstep(0.24, 0.78, billow * 0.55 + ridg * 0.45), 1.35);
    let foreground_lane = lobe_f * pow(smoothstep(0.58, 0.88, billow * 0.58 + n1.a * 0.42), 1.85) * 0.76;

    gas = (wall_emit * 0.78 + crest * 1.02 + lobe_f * fil_sharp * 0.28) * gas_dens * 0.86;
    dust = max(dust_cliff * 1.05, foreground_lane) * dust_dens * 1.08;

    let ion_w = smoothstep(-0.14, 0.32, ridge_dy) * (1.0 - smoothstep(0.14, 0.48, dust));
    let dust_col = mix(pb.color_c.rgb * 0.14, vec3f(0.032, 0.018, 0.015), 0.72);
    let gas_col = mix(pb.color_b.rgb, pb.color_a.rgb, smoothstep(0.95, 0.18, cav_d) * 0.88);
    tint = mix(dust_col, gas_col, clamp(ion_w + crest * 0.62, 0.0, 1.0));
  }

  let soft_dust = clamp(dust * env, 0.0, 1.0);
  let soft_gas = clamp(gas * env * (1.0 - smoothstep(0.25, 0.72, soft_dust)), 0.0, 1.0);
  return ProcField(soft_dust, soft_gas, clamp(tint, vec3f(0.0), vec3f(1.0)));
}

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(out_phys);
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }

  let uvw = (vec3f(gid) + vec3f(0.5)) / vec3f(dims);
  let box_u = vec3f(uvw.x, 1.0 - uvw.y, uvw.z);
  let vol_box = max(pb.vol_box.xyz, vec3f(0.5));
  let p_l = (box_u * 2.0 - vec3f(1.0)) * vol_box;

  let center = eval_proc_field(p_l);
  if (center.dust <= 0.004 && center.gas <= 0.004) {
    textureStore(out_phys, vec3i(gid), vec4f(0.0));
    textureStore(out_tint, vec3i(gid), vec4f(center.tint, 0.0));
    return;
  }

  // 3D central-difference dust gradient for backlit ionization rims.
  let eps = 0.036;
  let dx = eval_proc_field(p_l - vec3f(eps, 0.0, 0.0)).dust - eval_proc_field(p_l + vec3f(eps, 0.0, 0.0)).dust;
  let dy = eval_proc_field(p_l - vec3f(0.0, eps, 0.0)).dust - eval_proc_field(p_l + vec3f(0.0, eps, 0.0)).dust;
  let dz = eval_proc_field(p_l - vec3f(0.0, 0.0, eps)).dust - eval_proc_field(p_l + vec3f(0.0, 0.0, eps)).dust;
  let grad = vec3f(dx, dy, dz);
  let g_len = length(grad);
  let n_dir = select(vec3f(0.0, 1.0, 0.0), grad / max(g_len, 1e-5), g_len > 1e-4);
  let l_dir = normalize(pb.light_dir.xyz);

  // 8-tap self-shadow march toward the primary ionizing source.
  var tau = 0.0;
  let step_l = 0.14;
  for (var s = 1; s <= 8; s = s + 1) {
    let sp = p_l + l_dir * (f32(s) * step_l);
    let f_s = eval_proc_field(sp);
    tau = tau + (f_s.dust * 4.8 + f_s.gas * 0.35) * step_l;
    if (tau > 5.5) {
      break;
    }
  }
  let light = clamp(exp(-tau * 0.85), 0.02, 1.0);
  let rim_mask = smoothstep(0.05, 0.24, center.dust) * (1.0 - smoothstep(0.28, 0.56, center.dust)) * smoothstep(0.015, 0.12, g_len);
  let ndotl = clamp(dot(n_dir, l_dir), 0.0, 1.0);
  let rim = clamp(rim_mask * light * smoothstep(0.24, 0.85, ndotl) * pow(ndotl, 1.8) * 1.9, 0.0, 1.0);
  let bounce = clamp((center.dust * 0.24 + center.gas * 0.88) * (0.25 + 0.75 * light), 0.0, 1.0);

  let inv_gamma = 1.0 / 1.85;
  let tint_enc = pow(clamp(center.tint, vec3f(0.0), vec3f(1.0)), vec3f(inv_gamma));

  textureStore(out_phys, vec3i(gid), vec4f(center.dust, center.gas, light, rim));
  textureStore(out_tint, vec3i(gid), vec4f(tint_enc, bounce));
}
