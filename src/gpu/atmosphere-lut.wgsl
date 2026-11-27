// Compute precomputation for physical Hillaire / UE5 Sky-Atmosphere LUTs:
//   - `cs_transmittance`: 256 x 64 x 8 optical-depth transmittance LUT (`rgba16float` array)
//   - `cs_multiscatter`: 32 x 32 x 8 infinite-bounce isotropic multiple-scattering LUT (`rgba16float` array)

const ATMO_R_BOTTOM: f32 = 6360.0;
const ATMO_R_TOP: f32 = 6460.0;
const ATMO_HEIGHT: f32 = 100.0;
const ATMO_PI: f32 = 3.14159265359;

struct AtmoArchetypeParams {
  // xyz: beta_r (km^-1), w: scale height H_r (km)
  rayleigh: vec4f,
  // xyz: beta_m_scat (km^-1), w: scale height H_m (km)
  mie: vec4f,
  // xyz: beta_abs (km^-1), w: mie extinction multiplier (scat -> ext)
  absorption: vec4f,
  // x: absorption peak height (km), y: absorption half-width (km), z: mie_g, w: visual gain
  extra: vec4f,
};

struct AtmoArchetypeTable {
  entries: array<AtmoArchetypeParams, 8>,
};

@group(0) @binding(0) var<uniform> table: AtmoArchetypeTable;

@group(1) @binding(0) var trans_out: texture_storage_2d_array<rgba16float, write>;

@group(2) @binding(0) var trans_in: texture_2d_array<f32>;
@group(2) @binding(1) var lut_sampler: sampler;
@group(2) @binding(2) var ms_out: texture_storage_2d_array<rgba16float, write>;

fn eval_density(h_km: f32, p: AtmoArchetypeParams) -> vec3f {
  let h = max(h_km, 0.0);
  let rho_r = exp(-h / max(p.rayleigh.w, 0.1));
  let rho_m = exp(-h / max(p.mie.w, 0.1));
  let rho_abs = max(0.0, 1.0 - abs(h - p.extra.x) / max(p.extra.y, 0.1));
  return vec3f(rho_r, rho_m, rho_abs);
}

fn ray_sphere_pos(r_km: f32, mu: f32, radius_km: f32) -> f32 {
  let disc = r_km * r_km * (mu * mu - 1.0) + radius_km * radius_km;
  if (disc < 0.0) {
    return -1.0;
  }
  let s = sqrt(disc);
  let t0 = -r_km * mu - s;
  let t1 = -r_km * mu + s;
  if (t0 >= 0.0) {
    return t0;
  }
  if (t1 >= 0.0) {
    return t1;
  }
  return -1.0;
}

fn ray_sphere_top(r_km: f32, mu: f32, radius_km: f32) -> f32 {
  let disc = max(0.0, r_km * r_km * (mu * mu - 1.0) + radius_km * radius_km);
  return max(0.0, -r_km * mu + sqrt(disc));
}

fn hits_ground(ro: vec3f, rd: vec3f) -> bool {
  let b = dot(ro, rd);
  let c = dot(ro, ro) - ATMO_R_BOTTOM * ATMO_R_BOTTOM;
  let disc = b * b - c;
  return disc >= 0.0 && (-b - sqrt(disc)) > 0.0;
}

fn uv_to_r_mu(x_mu: f32, x_r: f32) -> vec2f {
  let h_max = sqrt(max(ATMO_R_TOP * ATMO_R_TOP - ATMO_R_BOTTOM * ATMO_R_BOTTOM, 0.0));
  let rho = h_max * clamp(x_r, 0.0, 1.0);
  let r_km = sqrt(rho * rho + ATMO_R_BOTTOM * ATMO_R_BOTTOM);
  let d_min = ATMO_R_TOP - r_km;
  let d_max = rho + h_max;
  let d = d_min + clamp(x_mu, 0.0, 1.0) * (d_max - d_min);
  var mu = 1.0;
  if (d > 1e-5) {
    mu = clamp((h_max * h_max - rho * rho - d * d) / (2.0 * r_km * d), -1.0, 1.0);
  }
  return vec2f(r_km, mu);
}

fn r_mu_to_tex_uv(r_km: f32, mu: f32) -> vec2f {
  let r_c = clamp(r_km, ATMO_R_BOTTOM, ATMO_R_TOP);
  let h_max = sqrt(max(ATMO_R_TOP * ATMO_R_TOP - ATMO_R_BOTTOM * ATMO_R_BOTTOM, 0.0));
  let rho = sqrt(max(r_c * r_c - ATMO_R_BOTTOM * ATMO_R_BOTTOM, 0.0));
  let d = ray_sphere_top(r_c, clamp(mu, -1.0, 1.0), ATMO_R_TOP);
  let d_min = ATMO_R_TOP - r_c;
  let d_max = rho + h_max;
  let x_mu = clamp((d - d_min) / max(d_max - d_min, 1e-6), 0.0, 1.0);
  let x_r = clamp(rho / max(h_max, 1e-6), 0.0, 1.0);
  return vec2f((0.5 + x_mu * 255.0) / 256.0, (0.5 + x_r * 63.0) / 64.0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_transmittance(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= 256u || gid.y >= 64u || gid.z >= 8u) {
    return;
  }

  let x_mu = f32(gid.x) / 255.0;
  let x_r = f32(gid.y) / 63.0;
  let r_mu = uv_to_r_mu(x_mu, x_r);
  let r0 = r_mu.x;
  let mu = r_mu.y;
  let p = table.entries[gid.z];

  let d_top = ray_sphere_top(r0, mu, ATMO_R_TOP);
  let steps = 40;
  let dt = d_top / f32(steps);
  var tau = vec3f(0.0);

  for (var i = 0; i < 40; i = i + 1) {
    let t = (f32(i) + 0.5) * dt;
    let r = sqrt(max(r0 * r0 + t * t + 2.0 * r0 * mu * t, ATMO_R_BOTTOM * ATMO_R_BOTTOM));
    let rho = eval_density(r - ATMO_R_BOTTOM, p);
    let sigma_ext = p.rayleigh.xyz * rho.x
      + p.mie.xyz * (p.absorption.w * rho.y)
      + p.absorption.xyz * rho.z;
    tau = tau + sigma_ext * dt;
  }

  textureStore(trans_out, vec2i(gid.xy), i32(gid.z), vec4f(exp(-tau), 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn cs_multiscatter(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= 32u || gid.y >= 32u || gid.z >= 8u) {
    return;
  }

  let layer = i32(gid.z);
  let p = table.entries[gid.z];
  let u = f32(gid.x) / 31.0;
  let v = f32(gid.y) / 31.0;
  let mu_s = u * 2.0 - 1.0;
  let r0 = ATMO_R_BOTTOM + v * ATMO_HEIGHT;

  let ro = vec3f(0.0, r0, 0.0);
  let sun_dir = vec3f(sqrt(max(0.0, 1.0 - mu_s * mu_s)), mu_s, 0.0);

  const SAMPLES: i32 = 64;
  const STEPS: i32 = 20;
  const GROUND_ALBEDO: f32 = 0.28;
  const GOLDEN_ANGLE: f32 = 2.39996323;

  var l_2nd = vec3f(0.0);
  var f_ms = vec3f(0.0);

  for (var k = 0; k < 64; k = k + 1) {
    let z = 1.0 - (f32(k) + 0.5) * (2.0 / f32(SAMPLES));
    let r_xy = sqrt(max(0.0, 1.0 - z * z));
    let phi = f32(k) * GOLDEN_ANGLE;
    let rd = vec3f(r_xy * cos(phi), z, r_xy * sin(phi));

    let d_top = ray_sphere_top(r0, rd.y, ATMO_R_TOP);
    let d_ground = ray_sphere_pos(r0, rd.y, ATMO_R_BOTTOM);
    var t_max = d_top;
    var hit_g = false;
    if (d_ground > 0.0 && d_ground < d_top) {
      t_max = d_ground;
      hit_g = true;
    }

    let dt = max(t_max, 1e-4) / f32(STEPS);
    var l_ray = vec3f(0.0);
    var f_ray = vec3f(0.0);
    var throughput = vec3f(1.0);

    for (var i = 0; i < 20; i = i + 1) {
      let t = (f32(i) + 0.5) * dt;
      let pos = ro + rd * t;
      let r_p = max(length(pos), ATMO_R_BOTTOM);
      let rho = eval_density(r_p - ATMO_R_BOTTOM, p);
      let sigma_r = p.rayleigh.xyz * rho.x;
      let sigma_m = p.mie.xyz * rho.y;
      let sigma_scat = sigma_r + sigma_m;
      let sigma_ext = sigma_r + sigma_m * p.absorption.w + p.absorption.xyz * rho.z;

      let step_t = exp(-sigma_ext * dt);
      let mu_sun_p = dot(pos / r_p, sun_dir);
      let uv_t = r_mu_to_tex_uv(r_p, mu_sun_p);
      let t_sun = textureSampleLevel(trans_in, lut_sampler, uv_t, layer, 0.0).rgb;
      let sun_vis = select(1.0, 0.0, hits_ground(pos, sun_dir));

      let s_2nd = sigma_scat * (t_sun * sun_vis / (4.0 * ATMO_PI));
      let int_scale = (vec3f(1.0) - step_t) / max(sigma_ext, vec3f(1e-5));
      l_ray = l_ray + throughput * s_2nd * int_scale;
      f_ray = f_ray + throughput * sigma_scat * int_scale;
      throughput = throughput * step_t;
    }

    if (hit_g) {
      let pos_g = ro + rd * d_ground;
      let n_g = normalize(pos_g);
      let ndl_g = max(0.0, dot(n_g, sun_dir));
      let t_sun_g = textureSampleLevel(trans_in, lut_sampler, r_mu_to_tex_uv(ATMO_R_BOTTOM, dot(n_g, sun_dir)), layer, 0.0).rgb;
      l_ray = l_ray + throughput * t_sun_g * (ndl_g / ATMO_PI) * GROUND_ALBEDO;
    }

    l_2nd = l_2nd + l_ray * (1.0 / f32(SAMPLES));
    f_ms = f_ms + f_ray * (1.0 / f32(SAMPLES));
  }

  let psi = l_2nd / max(vec3f(1.0) - f_ms, vec3f(0.06));
  textureStore(ms_out, vec2i(gid.xy), layer, vec4f(max(psi, vec3f(0.0)), 1.0));
}
