// Full-scene HDR post-processing pipeline for Cairn:
//   1. 256-bin log2 luminance histogram (`cs_histogram`) + temporal eye adaptation (`cs_adapt_exposure`)
//   2. 6-level Jimenez 13-tap downsample (with Karis average on mip 0 prefilter) + 9-tap tent upsample bloom
//   3. Blender 4.0 AgX Punchy filmic tonemapping + IGN triangular dither (`fs_tonemap`)

struct PostParams {
  // x: 1/srcW, y: 1/srcH, z: srcW, w: srcH
  texel_size: vec4f,
  // x: threshold, y: knee, z: bloom_strength, w: max_radiance
  bloom_params: vec4f,
  // x: min_log_lum, y: inv_log_lum_range, z: min_exposure, w: max_exposure
  exposure_params: vec4f,
  // x: dt_s, y: speed_up, z: speed_down, w: flags (0=auto, 1=fixed 1.0, 2=bypass linear)
  adapt_params: vec4f,
  // x: key_value, y: low_percent, z: high_percent, w: filter_radius
  target_params: vec4f,
};

@group(0) @binding(0) var<uniform> post: PostParams;

@group(1) @binding(0) var src_tex: texture_2d<f32>;
@group(1) @binding(1) var linear_sampler: sampler;
@group(1) @binding(2) var bloom_tex: texture_2d<f32>;
@group(1) @binding(3) var<storage, read> exposure_ro: vec4f;
@group(1) @binding(4) var<storage, read_write> histogram: array<atomic<u32>, 256>;
@group(1) @binding(5) var<storage, read_write> exposure_state: vec4f;

struct FullscreenOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_fullscreen(@builtin(vertex_index) index: u32) -> FullscreenOut {
  var corners = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  let ndc = corners[index];
  var out: FullscreenOut;
  out.position = vec4f(ndc, 0.0, 1.0);
  out.uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  return out;
}

fn luma(c: vec3f) -> f32 {
  return dot(max(c, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
}

fn karis_weight(c: vec3f) -> f32 {
  let l = luma(c);
  return 1.0 / (1.0 + l);
}

fn soft_threshold(c: vec3f, threshold: f32, knee: f32) -> vec3f {
  let br = max(c.r, max(c.g, c.b));
  let k = max(knee, 1e-4);
  var rq = clamp(br - threshold + k, 0.0, 2.0 * k);
  rq = (rq * rq) / (4.0 * k);
  let w = max(rq, br - threshold) / max(br, 1e-5);
  return max(c, vec3f(0.0)) * w;
}

fn sample_src(uv: vec2f) -> vec3f {
  return clamp(textureSampleLevel(src_tex, linear_sampler, uv, 0.0).rgb, vec3f(0.0), vec3f(post.bloom_params.w));
}

@fragment
fn fs_bloom_prefilter(in: FullscreenOut) -> @location(0) vec4f {
  let ts = post.texel_size.xy;
  let uv = in.uv;

  // Jimenez 13-tap downsample pattern with Karis average across the 5 2x2 sub-boxes to suppress
  // 1px bright-star firefly shimmer during camera pans.
  let a = sample_src(uv + vec2f(-2.0,  2.0) * ts);
  let b = sample_src(uv + vec2f( 0.0,  2.0) * ts);
  let c = sample_src(uv + vec2f( 2.0,  2.0) * ts);
  let d = sample_src(uv + vec2f(-1.0,  1.0) * ts);
  let e = sample_src(uv + vec2f( 1.0,  1.0) * ts);
  let f = sample_src(uv + vec2f(-2.0,  0.0) * ts);
  let g = sample_src(uv);
  let h = sample_src(uv + vec2f( 2.0,  0.0) * ts);
  let i = sample_src(uv + vec2f(-1.0, -1.0) * ts);
  let j = sample_src(uv + vec2f( 1.0, -1.0) * ts);
  let k = sample_src(uv + vec2f(-2.0, -2.0) * ts);
  let l = sample_src(uv + vec2f( 0.0, -2.0) * ts);
  let m = sample_src(uv + vec2f( 2.0, -2.0) * ts);

  var g0 = (a + b + f + g) * 0.25;
  var g1 = (b + c + g + h) * 0.25;
  var g2 = (f + g + k + l) * 0.25;
  var g3 = (g + h + l + m) * 0.25;
  var g4 = (d + e + i + j) * 0.25;

  let w0 = karis_weight(g0) * 0.125;
  let w1 = karis_weight(g1) * 0.125;
  let w2 = karis_weight(g2) * 0.125;
  let w3 = karis_weight(g3) * 0.125;
  let w4 = karis_weight(g4) * 0.5;
  let wsum = max(w0 + w1 + w2 + w3 + w4, 1e-5);
  let avg = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / wsum;

  let bloom = soft_threshold(avg, post.bloom_params.x, post.bloom_params.y);
  return vec4f(bloom, 1.0);
}

@fragment
fn fs_bloom_downsample(in: FullscreenOut) -> @location(0) vec4f {
  let ts = post.texel_size.xy;
  let uv = in.uv;

  let a = sample_src(uv + vec2f(-2.0,  2.0) * ts);
  let b = sample_src(uv + vec2f( 0.0,  2.0) * ts);
  let c = sample_src(uv + vec2f( 2.0,  2.0) * ts);
  let d = sample_src(uv + vec2f(-1.0,  1.0) * ts);
  let e = sample_src(uv + vec2f( 1.0,  1.0) * ts);
  let f = sample_src(uv + vec2f(-2.0,  0.0) * ts);
  let g = sample_src(uv);
  let h = sample_src(uv + vec2f( 2.0,  0.0) * ts);
  let i = sample_src(uv + vec2f(-1.0, -1.0) * ts);
  let j = sample_src(uv + vec2f( 1.0, -1.0) * ts);
  let k = sample_src(uv + vec2f(-2.0, -2.0) * ts);
  let l = sample_src(uv + vec2f( 0.0, -2.0) * ts);
  let m = sample_src(uv + vec2f( 2.0, -2.0) * ts);

  let down = g * 0.125
    + (a + c + k + m) * 0.03125
    + (b + f + h + l) * 0.0625
    + (d + e + i + j) * 0.125;
  return vec4f(max(down, vec3f(0.0)), 1.0);
}

@fragment
fn fs_bloom_upsample(in: FullscreenOut) -> @location(0) vec4f {
  let ts = post.texel_size.xy * post.target_params.w;
  let uv = in.uv;

  let a = textureSampleLevel(src_tex, linear_sampler, uv + vec2f(-ts.x,  ts.y), 0.0).rgb;
  let b = textureSampleLevel(src_tex, linear_sampler, uv + vec2f(  0.0,  ts.y), 0.0).rgb;
  let c = textureSampleLevel(src_tex, linear_sampler, uv + vec2f( ts.x,  ts.y), 0.0).rgb;
  let d = textureSampleLevel(src_tex, linear_sampler, uv + vec2f(-ts.x,   0.0), 0.0).rgb;
  let e = textureSampleLevel(src_tex, linear_sampler, uv,                        0.0).rgb;
  let f = textureSampleLevel(src_tex, linear_sampler, uv + vec2f( ts.x,   0.0), 0.0).rgb;
  let g = textureSampleLevel(src_tex, linear_sampler, uv + vec2f(-ts.x, -ts.y), 0.0).rgb;
  let h = textureSampleLevel(src_tex, linear_sampler, uv + vec2f(  0.0, -ts.y), 0.0).rgb;
  let i = textureSampleLevel(src_tex, linear_sampler, uv + vec2f( ts.x, -ts.y), 0.0).rgb;

  let up = (a + c + g + i) * 1.0 + (b + d + f + h) * 2.0 + e * 4.0;
  return vec4f(max(up * (1.0 / 16.0), vec3f(0.0)), 1.0);
}

var<workgroup> local_hist: array<atomic<u32>, 256>;

@compute @workgroup_size(16, 16)
fn cs_histogram(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32,
) {
  atomicStore(&local_hist[lid], 0u);
  workgroupBarrier();

  let dims = textureDimensions(src_tex, 0);
  let sample_offset = min(vec2u(2u), dims / vec2u(2u));
  let coord = gid.xy * 4u + sample_offset;
  if (coord.x < dims.x && coord.y < dims.y) {
    let rgb = textureLoad(src_tex, vec2i(coord), 0).rgb;
    let lum = luma(rgb);
    var bin: u32 = 0u;
    if (lum >= 0.004) {
      let log_norm = clamp((log2(lum) - post.exposure_params.x) * post.exposure_params.y, 0.0, 1.0);
      bin = clamp(u32(log_norm * 254.0 + 1.0), 1u, 255u);
    }
    atomicAdd(&local_hist[bin], 1u);
  }
  workgroupBarrier();

  let count = atomicLoad(&local_hist[lid]);
  if (count > 0u) {
    atomicAdd(&histogram[lid], count);
  }
}

var<workgroup> shared_hist: array<u32, 256>;

@compute @workgroup_size(256)
fn cs_adapt_exposure(@builtin(local_invocation_index) idx: u32) {
  let count = atomicLoad(&histogram[idx]);
  atomicStore(&histogram[idx], 0u);
  shared_hist[idx] = count;
  workgroupBarrier();

  if (idx != 0u) {
    return;
  }

  var lit_pixels: u32 = 0u;
  for (var i: u32 = 1u; i < 256u; i = i + 1u) {
    lit_pixels = lit_pixels + shared_hist[i];
  }
  let total_pixels = lit_pixels + shared_hist[0];

  var avg_lum = post.target_params.x;
  var target_exp = 1.0;
  // Require >= 1% non-vacuum coverage before driving exposure off the scene histogram, so dark
  // intergalactic space never cranks exposure upward into noise.
  if (total_pixels > 0u && lit_pixels * 100u >= total_pixels) {
    let low_cut = f32(lit_pixels) * post.target_params.y;
    let high_cut = f32(lit_pixels) * post.target_params.z;

    var running: f32 = 0.0;
    var weighted_sum: f32 = 0.0;
    var weight_total: f32 = 0.0;
    for (var i: u32 = 1u; i < 256u; i = i + 1u) {
      let c = f32(shared_hist[i]);
      if (c <= 0.0) {
        continue;
      }
      let next_running = running + c;
      let start_k = max(running, low_cut);
      let end_k = min(next_running, high_cut);
      if (end_k > start_k) {
        let w = end_k - start_k;
        weighted_sum = weighted_sum + f32(i) * w;
        weight_total = weight_total + w;
      }
      running = next_running;
    }

    if (weight_total > 0.0) {
      let avg_bin = weighted_sum / weight_total;
      let log_norm = clamp((avg_bin - 0.5) / 254.0, 0.0, 1.0);
      let log_lum = log_norm / max(post.exposure_params.y, 1e-5) + post.exposure_params.x;
      avg_lum = exp2(log_lum);
      target_exp = clamp(
        post.target_params.x / max(avg_lum, 1e-4),
        post.exposure_params.z,
        post.exposure_params.w,
      );
    }
  }

  let prev_raw = exposure_state.x;
  let prev_exp = select(1.0, prev_raw, prev_raw > 0.01 && prev_raw < 100.0);
  let speed = select(post.adapt_params.y, post.adapt_params.z, target_exp < prev_exp);
  let dt = clamp(post.adapt_params.x, 0.0, 0.25);
  let new_exp = prev_exp + (target_exp - prev_exp) * (1.0 - exp(-dt * speed));
  exposure_state = vec4f(new_exp, avg_lum, target_exp, f32(lit_pixels));
}

// Blender 4.0 AgX column-major inset & outset matrices (sRGB / Rec.709 primaries).
const AGX_INSET = mat3x3f(
  vec3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051),
  vec3f(0.0784335999999992, 0.878468636469772, 0.0784336),
  vec3f(0.0792237451477643, 0.0791661274605434, 0.879142973793104),
);

const AGX_OUTSET = mat3x3f(
  vec3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438),
  vec3f(-0.0980208811401368, 1.15190312990417, -0.0980434501171241),
  vec3f(-0.0990297440797205, -0.0989611768448433, 1.15107367264116),
);

fn agx_contrast_approx(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
}

fn agx_punchy(hdr_linear: vec3f) -> vec3f {
  let peak = max(hdr_linear.r, max(hdr_linear.g, hdr_linear.b));
  if (peak <= 1e-7) {
    return vec3f(0.0);
  }
  let zero_gate = smoothstep(0.0, 2e-4, peak);
  var val = AGX_INSET * max(hdr_linear, vec3f(0.0));
  let min_ev = -12.47393;
  let max_ev = 4.026069;
  val = max(val, vec3f(1e-10));
  val = clamp((log2(val) - min_ev) / (max_ev - min_ev), vec3f(0.0), vec3f(1.0));
  val = agx_contrast_approx(val);

  // Punchy look (subtle contrast + saturation lift preserving deep space & warm/cool highlights).
  let l = luma(val);
  val = pow(max(val, vec3f(0.0)), vec3f(1.18));
  val = mix(vec3f(l), val, 1.18);

  let srgb = AGX_OUTSET * val;
  return clamp(srgb, vec3f(0.0), vec3f(1.0)) * zero_gate;
}

fn ign_tri_dither(frag_xy: vec2f) -> f32 {
  let r1 = fract(52.9829189 * fract(dot(frag_xy, vec2f(0.06711056, 0.00583715))));
  let r2 = fract(52.9829189 * fract(dot(frag_xy + vec2f(17.0, 31.0), vec2f(0.06711056, 0.00583715))));
  return (r1 + r2 - 1.0) / 255.0;
}

@fragment
fn fs_tonemap(in: FullscreenOut) -> @location(0) vec4f {
  let scene_rgb = max(textureLoad(src_tex, vec2i(in.position.xy), 0).rgb, vec3f(0.0));
  let mode = i32(round(post.adapt_params.w));
  if (mode == 2) {
    return vec4f(clamp(scene_rgb, vec3f(0.0), vec3f(1.0)), 1.0);
  }

  let bloom_rgb = max(textureSampleLevel(bloom_tex, linear_sampler, in.uv, 0.0).rgb, vec3f(0.0));
  let exp_raw = exposure_ro.x;
  let auto_exp = select(1.0, exp_raw, exp_raw > 0.01 && exp_raw < 100.0);
  let exp_val = select(auto_exp, 1.0, mode == 1);

  let hdr = (scene_rgb + bloom_rgb * post.bloom_params.z) * exp_val;
  let mapped = agx_punchy(hdr);
  let dithered = clamp(mapped + vec3f(ign_tri_dither(in.position.xy)), vec3f(0.0), vec3f(1.0));
  return vec4f(dithered, 1.0);
}
