// GPU compute generator for the 2048x2048 4x4 volumetric nebula splat/wisp texture atlas.
// Each 512x512 tile synthesizes a distinct feathered multi-octave filament silhouette:
//   r = alpha silhouette mask (soft edge -> zero at tile border, never boxy)
//   g = internal turbulent density modulation
//   b = wispy core/ridge accent
//   a = 1.0

@group(0) @binding(0) var out_atlas: texture_storage_2d<rgba8unorm, write>;

fn hash2(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453123);
}

fn vnoise2(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = hash2(i);
  let b = hash2(i + vec2f(1.0, 0.0));
  let c = hash2(i + vec2f(0.0, 1.0));
  let d = hash2(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm2(p_in: vec2f, rot_ang: f32) -> f32 {
  var p = p_in;
  let cs = cos(rot_ang);
  let sn = sin(rot_ang);
  var sum = 0.0;
  var amp = 0.5;
  for (var i = 0; i < 5; i = i + 1) {
    sum = sum + amp * vnoise2(p);
    p = vec2f(p.x * cs - p.y * sn, p.x * sn + p.y * cs) * 2.04 + vec2f(11.3, 7.7);
    amp = amp * 0.5;
  }
  return sum;
}

fn ridged2(p_in: vec2f) -> f32 {
  var p = p_in;
  var sum = 0.0;
  var amp = 0.55;
  for (var i = 0; i < 4; i = i + 1) {
    let n = 1.0 - abs(2.0 * vnoise2(p) - 1.0);
    sum = sum + amp * (n * n);
    p = p * 2.12 + vec2f(5.1, 13.7);
    amp = amp * 0.5;
  }
  return clamp(sum, 0.0, 1.0);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(out_atlas);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }

  let tile_size = 512u;
  let tx = gid.x / tile_size;
  let ty = gid.y / tile_size;
  let tile_idx = ty * 4u + tx;

  let lx = (f32(gid.x % tile_size) + 0.5) / f32(tile_size) * 2.0 - 1.0;
  let ly = (f32(gid.y % tile_size) + 0.5) / f32(tile_size) * 2.0 - 1.0;

  let seed = f32(tile_idx) * 17.31 + 3.7;
  let ang = f32(tile_idx % 4u) * 0.48 + 0.35;
  let stretch_x = select(0.95, 1.45, (tile_idx & 1u) == 0u);
  let stretch_y = select(1.42, 0.88, (tile_idx & 1u) == 0u);

  let q0 = vec2f(lx * stretch_x, ly * stretch_y) * 2.1 + vec2f(seed, seed * 0.61);
  let warp = vec2f(fbm2(q0 + vec2f(3.1, 1.7), ang) - 0.5, fbm2(q0 + vec2f(8.9, 5.3), ang) - 0.5);
  let f = fbm2(q0 * 1.4 + warp * 1.35, ang);
  let r = ridged2(q0 * 1.85 + warp * 1.55);

  let rad = length(vec2f(lx, ly)) + (f - 0.5) * 0.52 + (r - 0.5) * 0.24;
  let radial_env = smoothstep(0.94, 0.22, rad) * smoothstep(0.99, 0.72, max(abs(lx), abs(ly)));
  let wisp_cut = smoothstep(0.24, 0.78, f * 0.56 + r * 0.44);
  let alpha = clamp(radial_env * pow(wisp_cut, 1.15) * 1.25, 0.0, 1.0);
  let ridge = clamp(pow(r, 1.45) * radial_env * 1.3, 0.0, 1.0);

  textureStore(out_atlas, vec2i(gid.xy), vec4f(alpha, wisp_cut, ridge, 1.0));
}
