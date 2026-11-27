// Layer 0 stage shader.
//
// Expects `noise.wgsl` and `sky-dust.wgsl` (`SkyParams`, `eval_milky_way_volume`) prepended.

@group(0) @binding(0) var<uniform> params: SkyParams;
@group(1) @binding(0) var noise_lut: texture_3d<f32>;
@group(1) @binding(1) var noise_sampler: sampler;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  return vec4f(corners[index], 0.0, 1.0);
}

// --- precision probe -------------------------------------------------------------------
//
// Three markers at one depth, projected with a plain perspective divide. The only difference
// between the fixed and naive captures is the camera-relative position the CPU uploaded, so
// anything visible here is a coordinate bug and not a projection one.

fn probe_screen(position: vec3f, resolution: vec2f) -> vec2f {
  let depth = max(position.z, 0.000001);
  let aspect = resolution.x / max(resolution.y, 1.0);
  let ndc = vec2f(
    (position.x / depth) * params.probe_meta.y / aspect,
    (position.y / depth) * params.probe_meta.y,
  );
  return vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) * resolution;
}

fn probe_ring(at: vec2f, centre: vec2f, radius: f32, colour: vec3f) -> vec3f {
  let d = distance(at, centre);
  // A thin ring plus a small core: overlapping markers read as concentric rings, which is
  // what the naive path must produce.
  let ring = 1.0 - smoothstep(0.5, 1.5, abs(d - radius));
  let core = 1.0 - smoothstep(0.0, 1.5, d);
  return colour * max(ring, core * 0.6);
}

fn star_layer(p: vec2f, density: f32, seed: f32) -> f32 {
  let cell = floor(p);
  let local = fract(p);
  var sum = 0.0;

  for (var y = -1; y <= 1; y = y + 1) {
    for (var x = -1; x <= 1; x = x + 1) {
      let offset = vec2f(f32(x), f32(y));
      let id = cell + offset;
      let presence = hash21(id + vec2f(seed * 17.0, seed * 31.0));
      if (presence > density) {
        continue;
      }

      // Keep star centres strictly inside each cell so cube-face seams never clip dots.
      let jitter = vec2f(
        0.12 + 0.76 * hash21(id + vec2f(1.7, 3.1)),
        0.12 + 0.76 * hash21(id + vec2f(9.2, 5.3)),
      );
      let distance = length(local - (offset + jitter));
      let radius = 0.02 + 0.055 * hash21(id + vec2f(4.4, 8.8));
      let brightness = mix(0.25, 1.0, hash21(id + vec2f(7.7, 2.2)));
      let twinkle = 0.75 + 0.25 * sin(params.time * (0.2 + presence) + presence * 60.0);

      sum = sum + (1.0 - smoothstep(0.0, radius, distance)) * brightness * twinkle;
    }
  }

  return sum;
}

fn cube_star_layer(rd: vec3f, scale: f32, density: f32, seed: f32) -> f32 {
  let a = abs(rd);
  var uv = vec2f(0.0);
  var face = 0.0;
  if (a.x >= a.y && a.x >= a.z) {
    uv = vec2f(rd.z, rd.y) / max(a.x, 1e-6);
    face = select(1.0, 2.0, rd.x >= 0.0);
  } else if (a.y >= a.x && a.y >= a.z) {
    uv = vec2f(rd.x, rd.z) / max(a.y, 1e-6);
    face = select(3.0, 4.0, rd.y >= 0.0);
  } else {
    uv = vec2f(rd.x, rd.y) / max(a.z, 1e-6);
    face = select(5.0, 6.0, rd.z >= 0.0);
  }
  return star_layer(uv * scale, density, seed + face * 13.37);
}

@fragment
fn fs(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let resolution = max(params.resolution, vec2f(1.0));

  if (params.probe_meta.x > 0.5) {
    let a = probe_screen(params.probe_a.xyz, resolution);
    let b = probe_screen(params.probe_b.xyz, resolution);
    let c = probe_screen(params.probe_c.xyz, resolution);

    var probe = vec3f(0.010, 0.013, 0.020);
    let scale = max(params.probe_meta.z, 1.0);
    probe = probe + probe_ring(frag.xy, a, 20.0 * scale, vec3f(0.30, 0.65, 1.00));
    probe = probe + probe_ring(frag.xy, b, 14.0 * scale, vec3f(1.00, 0.72, 0.30));
    probe = probe + probe_ring(frag.xy, c, 8.0 * scale, vec3f(0.90, 0.95, 1.00));
    return vec4f(probe, 1.0);
  }

  var uv = (frag.xy / resolution) * 2.0 - 1.0;
  uv.x = uv.x * (resolution.x / resolution.y);

  // Exact 3D camera ray matching `reverseZProjection` (`ndc.y = +1` at top of viewport).
  let ndc = vec2f(
    (frag.x / resolution.x) * 2.0 - 1.0,
    1.0 - (frag.y / resolution.y) * 2.0,
  );
  let tan_y = max(params.cam_right.w, 1e-4);
  let aspect = max(params.cam_up.w, 1e-4);
  let rd = normalize(
    params.cam_forward.xyz
      + params.cam_right.xyz * (ndc.x * tan_y * aspect)
      + params.cam_up.xyz * (ndc.y * tan_y),
  );

  // Deep-space vacuum floor with crisp multi-scale background stars & subtle 3D-locked micro-dust.
  let sky_dir = rd * 18.0 + vec3f(params.seed * 0.31, params.seed * 0.73, params.seed * 0.49);
  let deep_lut = textureSampleLevel(noise_lut, noise_sampler, rd * 1.15 + vec3f(params.seed * 0.13), 0.0);
  let deep_stars_a = cube_star_layer(rd, 44.0, 0.24, params.seed);
  let deep_stars_b = cube_star_layer(rd, 72.0, 0.16, params.seed + 7.1);
  var color = vec3f(0.004, 0.006, 0.012)
    + vec3f(0.007, 0.010, 0.018) * deep_lut.r * 0.55
    + vec3f(0.84, 0.91, 1.00) * deep_stars_a * 0.22
    + vec3f(1.00, 0.92, 0.80) * deep_stars_b * 0.11;
  let _keep = sky_dir.x * 0.0;
  color = color + vec3f(_keep);

  // True 3D volumetric Milky Way gas clouds, luminous bulge, and Great Rift dust slab.
  let band_intensity = clamp(params.cam_forward.w, 0.0, 1.0);
  if (band_intensity > 0.001) {
    let vol = eval_milky_way_volume(rd, frag.xy, params, noise_lut, noise_sampler);
    let peak = max(vol.radiance.r, max(vol.radiance.g, vol.radiance.b));
    let rolled = mix(
      vol.radiance,
      (vol.radiance * 0.88) / (vol.radiance + vec3f(0.65)),
      smoothstep(0.28, 1.10, peak),
    );
    color = mix(color, color * vol.trans + rolled, band_intensity);
  }

  let vignette = 1.0 - 0.28 * dot(uv * 0.55, uv * 0.55);
  color = color * max(vignette, 0.0);

  return vec4f(color, 1.0);
}