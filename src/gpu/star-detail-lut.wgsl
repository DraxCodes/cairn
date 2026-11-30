// One-time WebGPU compute kernel generating a seamless 128^3 `rgba16float` solar detail LUT.
//
// Baked once per GPUDevice at startup so close-up views of stars render organic boiling
// photospheric granulation, fine magnetic plasma fibers, and micro-turbulence at 60+ FPS:
//   R = Domain-warped 3D periodic Voronoi F2-F1 coarse convective plumes (`period = 6.0`)
//   G = Domain-warped 3D periodic Voronoi F2-F1 fine secondary granules (`period = 12.0`)
//   B = Domain-warped ridged plasma filaments (`period = 8, 16`) for prominences, loops & spicules
//   A = Periodic 3D gradient micro-turbulence (`period = 16, 32`) for umbral dots & penumbra grain

@group(0) @binding(0) var out_tex: texture_storage_3d<rgba16float, write>;

fn wrap_cell(c: vec3i, p: i32) -> vec3i {
  return ((c % p) + vec3i(p)) % p;
}

fn pcg_u32(v: u32) -> u32 {
  var s = v * 747796405u + 2891336453u;
  let word = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (word >> 22u) ^ word;
}

fn hash33_periodic(cell: vec3i, period: i32, salt: f32) -> vec3f {
  let wc = vec3u(wrap_cell(cell, period));
  let su = u32(max(0.0, salt * 131.0));
  let hx = pcg_u32((wc.x * 374761393u) ^ (wc.y * 668265263u) ^ (wc.z * 2147483647u) ^ su);
  let hy = pcg_u32(hx ^ ((wc.y * 1274126177u) + 1013904223u));
  let hz = pcg_u32(hy ^ ((wc.z * 2246822519u) + 3266489917u));
  return vec3f(f32(hx & 0xFFFFu), f32(hy & 0xFFFFu), f32(hz & 0xFFFFu)) / 65535.0;
}

fn grad_dot_periodic(cell: vec3i, period: i32, salt: f32, d: vec3f) -> f32 {
  let h = hash33_periodic(cell, period, salt) * 2.0 - vec3f(1.0);
  let len = max(length(h), 1e-4);
  return dot(h / len, d);
}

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

fn warp_uvw(uvw: vec3f, amp: f32, salt: f32) -> vec3f {
  let wx = periodic_perlin3(uvw, 4.0, salt) - 0.5;
  let wy = periodic_perlin3(fract(uvw + vec3f(0.31, 0.17, 0.43)), 4.0, salt + 1.9) - 0.5;
  let wz = periodic_perlin3(fract(uvw + vec3f(0.13, 0.47, 0.29)), 4.0, salt + 3.7) - 0.5;
  return fract(uvw + vec3f(wx, wy, wz) * amp);
}

// Organic boiling convective solar cell via domain-warped 3D periodic Voronoi F2 - F1.
fn periodic_granule_cell(uvw: vec3f, period: f32, salt: f32) -> f32 {
  let p = uvw * period;
  let cell = vec3i(floor(p));
  let f = fract(p);
  let pi = i32(period);
  var min_d1 = 8.0;
  var min_d2 = 8.0;

  for (var dz = -1; dz <= 1; dz = dz + 1) {
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        let offset = vec3i(dx, dy, dz);
        let jitter = hash33_periodic(cell + offset, pi, salt);
        let d = vec3f(offset) + (0.08 + 0.84 * jitter) - f;
        let d2 = dot(d, d);
        if (d2 < min_d1) {
          min_d2 = min_d1;
          min_d1 = d2;
        } else if (d2 < min_d2) {
          min_d2 = d2;
        }
      }
    }
  }

  let d1 = sqrt(min_d1);
  let d2 = sqrt(min_d2);
  let edge = max(0.0, d2 - d1);
  let lane_shape = smoothstep(0.0, 0.36, edge);
  let pillow = pow(lane_shape, 0.72) * (0.58 + 0.42 * (1.0 - clamp(d1 * 1.15, 0.0, 1.0)));
  let boil = periodic_perlin3(uvw, period * 2.0, salt + 19.3);
  return clamp(pillow * (0.84 + 0.30 * boil), 0.0, 1.0);
}

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= 128u || gid.y >= 128u || gid.z >= 128u) {
    return;
  }
  let uvw = vec3f(gid) / 128.0;

  // R: Organic domain-warped boiling convective cells
  let w_coarse = warp_uvw(uvw, 0.068, 3.1);
  let granule_coarse = periodic_granule_cell(w_coarse, 6.0, 11.3);

  // G: Secondary fine granules (decorrelated phase & domain warp)
  let w_fine = warp_uvw(fract(uvw + vec3f(0.17, 0.31, 0.43)), 0.044, 7.7);
  let granule_fine = periodic_granule_cell(w_fine, 12.0, 29.7);

  // B: Sharp domain-warped fibrous plasma strands for prominences, loops, and spicules
  let warp_v = vec3f(
    periodic_perlin3(uvw, 4.0, 61.1) - 0.5,
    periodic_perlin3(fract(uvw + vec3f(0.37, 0.11, 0.23)), 4.0, 67.3) - 0.5,
    periodic_perlin3(fract(uvw + vec3f(0.19, 0.41, 0.07)), 4.0, 71.9) - 0.5,
  ) * 0.065;
  let wuvw = fract(uvw + warp_v);
  let r0_n = 1.0 - abs(2.0 * periodic_perlin3(wuvw, 8.0, 41.3) - 1.0);
  let r0 = pow(max(r0_n, 0.0), 2.2);
  let r1_n = 1.0 - abs(2.0 * periodic_perlin3(fract(wuvw + vec3f(0.23, 0.11, 0.37)), 16.0, 53.7) - 1.0);
  let r1 = pow(max(r1_n, 0.0), 2.2);
  let plasma_strands = clamp(r0 * 0.60 + r1 * 0.45, 0.0, 1.0);

  // A: Periodic 3D gradient micro-turbulence
  let d1 = periodic_perlin3(fract(uvw + vec3f(0.11, 0.31, 0.23)), 16.0, 83.1);
  let d2 = periodic_perlin3(fract(uvw + vec3f(0.29, 0.17, 0.41)), 32.0, 89.7);
  let micro_turb = clamp(d1 * 0.62 + d2 * 0.38, 0.0, 1.0);

  textureStore(
    out_tex,
    vec3i(gid),
    vec4f(granule_coarse, granule_fine, plasma_strands, micro_turb),
  );
}
