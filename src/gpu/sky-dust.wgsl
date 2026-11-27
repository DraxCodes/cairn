// True 3D volumetric Milky Way gas, star clouds, and Great Rift molecular dust slab.
// Shared across `stage0.wgsl`, `galaxy.wgsl` (foreground stars), and `galaxy-body.wgsl`
// (background galaxies) so clouds, core light, and dark dust lanes lock in 3D parallax.

struct SkyParams {
  resolution: vec2f,
  time: f32,
  seed: f32,
  camera_pos: vec4f,
  // x: yaw, y: pitch, z: differential spin speed (rad/s), w: spin time (s).
  camera_ori: vec4f,
  // Camera-relative, float32, computed on the CPU in double precision (ADR-0008).
  probe_a: vec4f,
  probe_b: vec4f,
  probe_c: vec4f,
  // x: 1 = draw the precision probe, y: focal length (1 / tan(fov / 2)), z: device pixel ratio.
  probe_meta: vec4f,
  // xyz: camera basis right/up/forward; w: tanHalfFovY / aspect / in-galaxy volume intensity.
  cam_right: vec4f,
  cam_up: vec4f,
  cam_forward: vec4f,
  // xyz: galactic disc unit u axis (matches `galaxyDiscBasis.u`), w: dust opacity.
  gal_u: vec4f,
  // xyz: galactic disc unit normal (`galaxyDiscBasis.normal`), w: disc thickness fraction.
  gal_normal: vec4f,
  // rgb: galaxy core colour, w: H-II region density.
  gal_core_col: vec4f,
  // rgb: outer arm colour, w: bulge/bar prominence factor.
  gal_arm_col: vec4f,
  // xyz: camera position relative to `galaxy.centre` in normalised galaxy coords (`ro / R`), w: spiral pitch.
  gal_cam_pos: vec4f,
};

struct MilkyWayVolumeSample {
  radiance: vec3f,
  trans: vec3f,
};

struct GalCloudSample {
  r: f32,
  disk_h: f32,
  arm_wave: f32,
  dust_mask: f32,
  dust_sigma: f32,
  n_macro: vec4f,
  n_cloud: vec4f,
};

const GAL_VOL_R_MAX: f32 = 1.44;
const GAL_VOL_H_MAX: f32 = 0.48;
const DUST_ABSORB: vec3f = vec3f(0.92, 1.00, 1.12);

fn to_gal_dir(v: vec3f, p: SkyParams) -> vec3f {
  let g_norm = normalize(p.gal_normal.xyz);
  let g_u_raw = p.gal_u.xyz - g_norm * dot(p.gal_u.xyz, g_norm);
  let g_u = normalize(select(vec3f(1.0, 0.0, 0.0), g_u_raw, dot(g_u_raw, g_u_raw) > 1e-6));
  // Matches `galaxyDiscBasis`: `cross(u, normal) = +v`.
  let g_v = cross(g_u, g_norm);
  return vec3f(dot(v, g_u), dot(v, g_norm), dot(v, g_v));
}

fn intersect_gal_bounds(ro: vec3f, rd: vec3f, h_max: f32, r_max: f32) -> vec2f {
  var t_near = 0.0;
  var t_far = 1e6;

  if (abs(rd.y) > 1e-6) {
    let ty0 = (-h_max - ro.y) / rd.y;
    let ty1 = (h_max - ro.y) / rd.y;
    t_near = max(t_near, min(ty0, ty1));
    t_far = min(t_far, max(ty0, ty1));
  } else if (abs(ro.y) > h_max) {
    return vec2f(1.0, 0.0);
  }

  let a = dot(rd.xz, rd.xz);
  let b = dot(ro.xz, rd.xz);
  let c = dot(ro.xz, ro.xz) - r_max * r_max;
  if (a > 1e-8) {
    let disc = b * b - a * c;
    if (disc <= 0.0) {
      return vec2f(1.0, 0.0);
    }
    let sq = sqrt(disc);
    t_near = max(t_near, (-b - sq) / a);
    t_far = min(t_far, (-b + sq) / a);
  } else if (c > 0.0) {
    return vec2f(1.0, 0.0);
  }

  return vec2f(t_near, t_far);
}

fn unrotate_gal_xz(xz: vec2f, r: f32, p: SkyParams) -> vec2f {
  let spin = p.camera_ori.z;
  if (spin == 0.0 || p.camera_ori.w == 0.0) {
    return xz;
  }
  let _unused_r = r * 0.0;
  let omega_p = spin * 0.28 + _unused_r;
  let angle = omega_p * p.camera_ori.w;
  let ca = cos(angle);
  let sa = sin(angle);
  return vec2f(xz.x * ca - xz.y * sa, xz.x * sa + xz.y * ca);
}

fn sample_gal_cloud_field(
  p_gal: vec3f,
  p: SkyParams,
  lut: texture_3d<f32>,
  samp: sampler,
  step_dt: f32,
) -> GalCloudSample {
  let r = length(p_gal.xz);
  let disk_h = clamp(p.gal_normal.w, 0.035, 0.16);
  let xz = unrotate_gal_xz(p_gal.xz, r, p);
  let s_off = vec3f(p.seed * 0.19, p.seed * 0.37, p.seed * 0.61);

  // Band-limited 3D LUT frequencies keep billowing clouds vertical + horizontal without Y-striping or stipple.
  let q_macro = vec3f(xz.x * 0.44, p_gal.y * 0.72, xz.y * 0.44) + s_off;
  let n_macro = textureSampleLevel(lut, samp, q_macro, 0.0);

  let q_cloud = vec3f(xz.x * 0.92, p_gal.y * 1.35, xz.y * 0.92)
    + s_off
    + vec3f((n_macro.r - 0.5) * 0.16, (n_macro.g - 0.5) * 0.10, -(n_macro.r - 0.5) * 0.16);
  let n_cloud = textureSampleLevel(lut, samp, q_cloud, 0.0);

  let arm_count = p.camera_pos.w;
  var arm_wave = 0.5;
  var dust_arm = 0.5;
  if (arm_count >= 1.5) {
    let pitch = clamp(p.gal_cam_pos.w, 1.2, 4.0);
    let theta = atan2(xz.y, xz.x);
    let log_r = log(max(r, 0.055));
    let arm_phase = (theta - log_r * pitch) * arm_count + (n_macro.r - 0.5) * 1.35;
    arm_wave = 0.5 + 0.5 * cos(arm_phase);
    // Cold molecular dust spurs peak along the inner/concave edge of spiral arms.
    dust_arm = 0.5 + 0.5 * cos(arm_phase + 0.65);
  }

  let warp_y = (n_macro.r - 0.5) * 0.052 + (n_cloud.r - 0.5) * 0.020;
  let eff_dust_h = max(disk_h * 0.44, step_dt * 1.05);
  let y_dust = (p_gal.y - warp_y) / eff_dust_h;
  let vert_dust = exp(-y_dust * y_dust) * ((disk_h * 0.44) / eff_dust_h);
  let y_spur = (abs(p_gal.y - warp_y) - disk_h * 0.40) / max(disk_h * 0.32, step_dt * 0.90);
  let spur_vert = exp(-y_spur * y_spur) * 0.24;

  // Bimodal cloud mask carves bold dark Great Rift complexes inside bright star-cloud banks.
  let cloud_val = n_macro.r * 0.44 + n_cloud.r * 0.30 + n_cloud.b * 0.26;
  let dust_raw = smoothstep(0.47, 0.70, cloud_val);
  let dust_mask = dust_raw * dust_raw;

  let rad_dust = smoothstep(1.36, 0.68, r)
    * smoothstep(0.02, 0.16, r)
    * exp(-max(0.0, r - 0.12) * 1.15);
  let dust_op = clamp(p.gal_u.w, 0.0, 1.4);
  let dust_sigma = select(
    0.0,
    dust_op
      * rad_dust
      * (vert_dust + spur_vert)
      * dust_mask
      * (0.65 + 0.70 * dust_arm)
      * 11.2,
    r <= GAL_VOL_R_MAX && abs(p_gal.y) <= max(disk_h * 2.4, GAL_VOL_H_MAX),
  );

  return GalCloudSample(r, disk_h, arm_wave, dust_mask, dust_sigma, n_macro, n_cloud);
}

fn eval_gal_dust_sigma(
  p_gal: vec3f,
  p: SkyParams,
  lut: texture_3d<f32>,
  samp: sampler,
) -> f32 {
  let r = length(p_gal.xz);
  let disk_h = clamp(p.gal_normal.w, 0.035, 0.16);
  if (r > GAL_VOL_R_MAX || abs(p_gal.y) > max(disk_h * 2.4, GAL_VOL_H_MAX)) {
    return 0.0;
  }
  return sample_gal_cloud_field(p_gal, p, lut, samp, 0.0).dust_sigma;
}

fn eval_milky_way_volume(
  rd_world: vec3f,
  frag_xy: vec2f,
  p: SkyParams,
  lut: texture_3d<f32>,
  samp: sampler,
) -> MilkyWayVolumeSample {
  let ro = p.gal_cam_pos.xyz;
  let rd = normalize(to_gal_dir(rd_world, p));
  let bounds = intersect_gal_bounds(ro, rd, GAL_VOL_H_MAX, GAL_VOL_R_MAX);
  let t_near = bounds.x;
  let t_far = bounds.y;
  let span = t_far - t_near;
  if (span <= 1e-4) {
    return MilkyWayVolumeSample(vec3f(0.0), vec3f(1.0));
  }

  let steps: i32 = select(22, 16, p.resolution.y > 1600.0);
  let hash_j = fract(sin(dot(frag_xy, vec2f(12.9898, 78.233))) * 43758.5453);
  let jitter = 0.5 + (hash_j - 0.5) * 0.14;

  let hii_den = clamp(p.gal_core_col.w, 0.0, 1.4);
  let bulge_factor = clamp(p.gal_arm_col.w, 0.25, 1.4);
  let core_tint = mix(p.gal_core_col.rgb, vec3f(1.00, 0.91, 0.74), 0.40);
  let arm_tint = mix(p.gal_arm_col.rgb, vec3f(0.46, 0.65, 1.00), 0.48);
  let mid_tint = mix(arm_tint, core_tint, 0.46);

  var trans = vec3f(1.0);
  var accum = vec3f(0.0);

  for (var i = 0; i < steps; i = i + 1) {
    // Stratified front-weighted steps with anti-aliased sheet thickness avoid both striping and stipple.
    let u = (f32(i) + jitter) / f32(steps);
    let t = t_near + span * (0.42 * u + 0.58 * u * u);
    let dt = span * (0.42 + 1.16 * u) / f32(steps);

    let dust_near = smoothstep(0.008, 0.045, t);
    let emis_near = smoothstep(0.012, 0.055, t);
    if (dust_near <= 0.001 && emis_near <= 0.001) {
      continue;
    }

    let p_gal = ro + rd * t;
    let c = sample_gal_cloud_field(p_gal, p, lut, samp, dt);

    let y_star = p_gal.y / (c.disk_h * 1.05);
    let vert_star = exp(-y_star * y_star);
    let rad_star = smoothstep(1.42, 0.72, c.r) * exp(-max(0.0, c.r - 0.10) * 1.18);
    let cloud_base = c.n_macro.r * 0.50 + c.n_cloud.g * 0.32 + c.n_cloud.r * 0.18;
    let cloud_wisp = smoothstep(0.24, 0.82, cloud_base);

    let bulge_pos = vec2f(c.r / 0.30, p_gal.y / (c.disk_h * 1.95));
    let bulge = bulge_factor * exp(-dot(bulge_pos, bulge_pos) * 1.50);

    let disc_glow = rad_star * vert_star * (0.36 + 0.64 * cloud_wisp) * (0.55 + 0.65 * c.arm_wave);
    let radial_band = mix(arm_tint, mid_tint, exp(-c.r * 1.65));
    let star_col = mix(radial_band, core_tint, exp(-c.r * 2.85));
    let hii_mask = smoothstep(0.58, 0.86, cloud_base) * c.arm_wave * rad_star * vert_star * hii_den;
    let hii_col = vec3f(0.96, 0.30, 0.56) * hii_mask * 0.36;
    let emis_rgb = (star_col * disc_glow * 1.82 + core_tint * bulge * 2.75 + hii_col)
      * emis_near
      * (1.0 - 0.72 * smoothstep(0.08, 0.50, c.dust_mask));

    let step_tau = c.dust_sigma * dust_near * dt * DUST_ABSORB;
    let step_trans = exp(-step_tau);
    let step_scatter = emis_rgb * dt * (vec3f(1.0) - step_trans) / max(step_tau, vec3f(1e-4));

    accum = accum + trans * step_scatter;
    trans = trans * step_trans;
    if (max(trans.r, max(trans.g, trans.b)) < 0.02) {
      break;
    }
  }

  return MilkyWayVolumeSample(accum, trans);
}

fn eval_milky_way_dust_trans(
  rd_world: vec3f,
  max_dist_gal: f32,
  p: SkyParams,
  lut: texture_3d<f32>,
  samp: sampler,
) -> vec3f {
  let band_intensity = clamp(p.cam_forward.w, 0.0, 1.0);
  if (band_intensity <= 0.001 || p.gal_u.w <= 0.005 || max_dist_gal <= 0.015) {
    return vec3f(1.0);
  }

  let ro = p.gal_cam_pos.xyz;
  let rd = normalize(to_gal_dir(rd_world, p));
  let dust_h = max(clamp(p.gal_normal.w, 0.035, 0.16) * 2.4, GAL_VOL_H_MAX);
  let bounds = intersect_gal_bounds(ro, rd, dust_h, GAL_VOL_R_MAX);
  let t_near = bounds.x;
  let t_far = min(bounds.y, max_dist_gal);
  let span = t_far - t_near;
  if (span <= 1e-4) {
    return vec3f(1.0);
  }

  let steps: i32 = 6;
  var tau = 0.0;
  for (var i = 0; i < steps; i = i + 1) {
    let u = (f32(i) + 0.5) / f32(steps);
    let t = t_near + span * (0.42 * u + 0.58 * u * u);
    let dt = span * (0.42 + 1.16 * u) / f32(steps);
    let dust_near = smoothstep(0.008, 0.045, t);
    if (dust_near > 0.001) {
      tau = tau + sample_gal_cloud_field(ro + rd * t, p, lut, samp, dt).dust_sigma * dt * dust_near;
    }
  }

  let trans = exp(-tau * DUST_ABSORB);
  return mix(vec3f(1.0), trans, band_intensity);
}
