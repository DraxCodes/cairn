// One-time WebGPU compute kernel generating a seamless 128³ 3D volumetric noise LUT.
//
// Uses true periodic 3D gradient (Perlin) noise + domain-warped gradients + periodic Worley F1,
// completely eliminating axis-aligned cube/grid artifacts at every magnification:
//   R = 4-octave periodic 3D gradient FBM (billowing isotropic clouds)
//   G = 3-octave periodic inverted Worley cellular F1 (cauliflower pillars & sculpted fronts)
//   B = domain-warped 3D gradient ridged tendrils (gossamer filamentary shock webs, zero squares)
//   A = high-frequency gradient turbulence (crisp dust rims & sheared plasma micro-structure)

@group(0) @binding(0) var out_tex: texture_storage_3d<rgba8unorm, write>;

fn wrap_cell(c: vec3i, p: i32) -> vec3i {
  return ((c % p) + vec3i(p)) % p;
}

fn hash33_periodic(cell: vec3i, period: i32, salt: f32) -> vec3f {
  let wc = wrap_cell(cell, period);
  var p3 = fract(vec3f(wc) * vec3f(0.1031, 0.1030, 0.0973) + vec3f(salt * 0.017));
  p3 = p3 + dot(p3, p3.yxz + vec3f(33.33));
  return fract((p3.xxy + p3.yxx) * p3.zyx);
}

fn grad_dot_periodic(cell: vec3i, period: i32, salt: f32, d: vec3f) -> f32 {
  let h = hash33_periodic(cell, period, salt) * 2.0 - vec3f(1.0);
  let len = max(length(h), 1e-4);
  return dot(h / len, d);
}

// Periodic 3D gradient (Perlin) noise normalized cleanly to ~[0, 1].
fn periodic_perlin3(uvw: vec3f, period: f32, salt: f32) -> f32 {
  let p = uvw * period;
  let cell = vec3i(floor(p));
  let f = fract(p);
  let w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let pi = i32(period);

  let n000 = grad_dot_periodic(cell + vec3i(0, 0, 0), pi, salt, f - vec3f(0.0, 0.0, 0.0));
  let n100 = grad_dot_periodic(cell + vec3i(1, 0, 0), pi, salt, f - vec3f(1.0, 0.0, 0.0));
  let n010 = grad_dot_periodic(cell + vec3i(0, 1, 0), pi, salt, f - vec3f(0.0, 1.0, 0.0));
  let n110 = grad_dot_periodic(cell + vec3i(1, 1, 0), pi, salt, f - vec3f(1.0, 1.0, 0.0));
  let n001 = grad_dot_periodic(cell + vec3i(0, 0, 1), pi, salt, f - vec3f(0.0, 0.0, 1.0));
  let n101 = grad_dot_periodic(cell + vec3i(1, 0, 1), pi, salt, f - vec3f(1.0, 0.0, 1.0));
  let n011 = grad_dot_periodic(cell + vec3i(0, 1, 1), pi, salt, f - vec3f(0.0, 1.0, 1.0));
  let n111 = grad_dot_periodic(cell + vec3i(1, 1, 1), pi, salt, f - vec3f(1.0, 1.0, 1.0));

  let x00 = mix(n000, n100, w.x);
  let x10 = mix(n010, n110, w.x);
  let x01 = mix(n001, n101, w.x);
  let x11 = mix(n011, n111, w.x);
  let val = mix(mix(x00, x10, w.y), mix(x01, x11, w.y), w.z);
  return clamp(0.5 + 0.65 * val, 0.0, 1.0);
}

fn periodic_worley3(uvw: vec3f, period: f32, salt: f32) -> f32 {
  let p = uvw * period;
  let cell = vec3i(floor(p));
  let f = fract(p);
  let pi = i32(period);
  var min_d2 = 4.0;

  for (var dz = -1; dz <= 1; dz = dz + 1) {
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        let offset = vec3i(dx, dy, dz);
        let jitter = hash33_periodic(cell + offset, pi, salt);
        let d = vec3f(offset) + (0.14 + 0.72 * jitter) - f;
        min_d2 = min(min_d2, dot(d, d));
      }
    }
  }
  return 1.0 - clamp(sqrt(min_d2), 0.0, 1.0);
}

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= 128u || gid.y >= 128u || gid.z >= 128u) {
    return;
  }
  let uvw = vec3f(gid) / 128.0;

  // R: 4-octave periodic 3D gradient FBM (smooth isotropic billowing density)
  let f1 = periodic_perlin3(uvw, 4.0, 1.1);
  let f2 = periodic_perlin3(uvw + vec3f(0.13, 0.27, 0.41), 8.0, 2.3);
  let f3 = periodic_perlin3(uvw + vec3f(0.31, 0.07, 0.19), 16.0, 3.7);
  let f4 = periodic_perlin3(uvw + vec3f(0.47, 0.23, 0.11), 32.0, 5.1);
  let cloud_fbm = clamp(f1 * 0.48 + f2 * 0.28 + f3 * 0.15 + f4 * 0.09, 0.0, 1.0);

  // G: 3-octave periodic inverted Worley cellular noise
  let w1 = periodic_worley3(uvw, 4.0, 7.3);
  let w2 = periodic_worley3(uvw + vec3f(0.19, 0.37, 0.05), 8.0, 11.9);
  let w3 = periodic_worley3(uvw + vec3f(0.43, 0.11, 0.29), 16.0, 17.7);
  let worley_billow = clamp(w1 * 0.56 + w2 * 0.29 + w3 * 0.15, 0.0, 1.0);

  // B: Domain-warped 3D gradient ridged tendrils (period stays >= 1 so warp wraps seamlessly)
  let warp_v = vec3f(
    periodic_perlin3(uvw, 3.0, 53.1) - 0.5,
    periodic_perlin3(uvw + vec3f(0.37, 0.11, 0.23), 3.0, 59.7) - 0.5,
    periodic_perlin3(uvw + vec3f(0.19, 0.41, 0.07), 3.0, 61.3) - 0.5,
  ) * 0.11;
  let wuvw = fract(uvw + warp_v);
  let r0_n = 1.0 - abs(2.0 * periodic_perlin3(wuvw, 5.0, 23.1) - 1.0);
  let r0 = r0_n * r0_n;
  let r1_n = 1.0 - abs(2.0 * periodic_perlin3(fract(wuvw + vec3f(0.07, 0.43, 0.17)), 10.0, 29.3) - 1.0);
  let r1 = r1_n * r1_n * clamp(r0 * 1.5, 0.25, 1.0);
  let r2_n = 1.0 - abs(2.0 * periodic_perlin3(fract(wuvw + vec3f(0.33, 0.29, 0.09)), 20.0, 37.9) - 1.0);
  let r2 = r2_n * r2_n * clamp(r1 * 1.5, 0.25, 1.0);
  let ridged_fil = clamp((r0 * 0.46 + r1 * 0.34 + r2 * 0.22) * 1.06, 0.0, 1.0);

  // A: high-frequency gradient turbulence
  let d1 = periodic_perlin3(uvw + vec3f(0.11, 0.31, 0.23), 12.0, 41.3);
  let d2 = periodic_perlin3(uvw + vec3f(0.29, 0.17, 0.41), 24.0, 47.7);
  let detail_turb = clamp(d1 * 0.62 + d2 * 0.38, 0.0, 1.0);

  textureStore(out_tex, vec3i(gid), vec4f(cloud_fbm, worley_billow, ridged_fil, detail_turb));
}
