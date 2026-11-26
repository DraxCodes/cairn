// Procedural continuous galaxy-body & intergalactic object shader.
//
// Accumulated additively into the shared `rgba16float` HDR target before `galaxy.wgsl`'s
// soft-shoulder tone-mapping composite, so both the continuous gas/dust/bulge structure of the
// home galaxy and hundreds of distant addressable galaxies & intergalactic anomalies share one
// luminance ceiling (`ceil_lum = 0.79`).
//
// Expects `noise.wgsl` to be prepended at compile time (`fbm`, `value_noise`, `hash21`).

struct Galaxy {
  view_proj: mat4x4f,
  camera_right: vec4f,
  camera_up: vec4f,
  frame_info: vec4f,
  disc_centre_radius: vec4f,
  disc_normal_spin: vec4f,
};

@group(0) @binding(0) var<uniform> galaxy: Galaxy;

struct BodyOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  // x: kind code (0..8), y: armCount, z: spiralPitch, w: brightness
  @location(1) meta_a: vec4f,
  // x: barStrength, y: bulgeRadius, z: armSpread, w: armNoise
  @location(2) shape_a: vec4f,
  // x: dustOpacity, y: emissionOpacity, z: hiiDensity, w: seedSalt
  @location(3) shape_b: vec4f,
  @location(4) core_col: vec4f,
  @location(5) arm_col: vec4f,
};

@vertex
fn vs_body(
  @builtin(vertex_index) vertex_index: u32,
  @location(0) center_kind: vec4f,
  @location(1) axis_u_arms: vec4f,
  @location(2) axis_v_pitch: vec4f,
  @location(3) shape_a: vec4f,
  @location(4) shape_b: vec4f,
  @location(5) core_col: vec4f,
  @location(6) arm_col: vec4f,
) -> BodyOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  // Span [-1.35, 1.35] so outer exponential haloes fade smoothly to 0 before the quad border.
  let uv = corners[vertex_index] * 1.35;
  let kind = i32(round(center_kind.w));
  let radius_units = arm_col.a;

  var offset = axis_u_arms.xyz * uv.x + axis_v_pitch.xyz * uv.y;
  if (kind == 2 || kind >= 6) {
    // Ellipticals and intergalactic point/compact anomalies face the camera directly.
    offset = (galaxy.camera_right.xyz * uv.x + galaxy.camera_up.xyz * uv.y) * radius_units;
  } else {
    // Give inclined/edge-on discs subtle vertical thickness so edge-on views glow as soft bands
    // instead of vanishing to zero-pixel slivers.
    let c_len = length(center_kind.xyz);
    let view_dir = select(vec3f(0.0, 0.0, 1.0), -center_kind.xyz / max(c_len, 1e-6), c_len > 1e-6);
    let raw_normal = cross(axis_u_arms.xyz, axis_v_pitch.xyz);
    let n_len = length(raw_normal);
    let normal = select(vec3f(0.0, 1.0, 0.0), raw_normal / max(n_len, 1e-6), n_len > 1e-6);
    let edge_on = 1.0 - abs(dot(view_dir, normal));
    offset = offset + galaxy.camera_up.xyz * (uv.y * radius_units * 0.16 * edge_on);
  }

  let world = center_kind.xyz + offset;

  var out: BodyOut;
  out.position = galaxy.view_proj * vec4f(world, 1.0);
  out.uv = uv;
  out.meta_a = vec4f(center_kind.w, axis_u_arms.w, axis_v_pitch.w, shape_b.z);
  out.shape_a = shape_a;
  out.shape_b = vec4f(shape_b.x, shape_b.y, core_col.a, shape_b.w);
  out.core_col = vec4f(core_col.rgb, 1.0);
  out.arm_col = vec4f(arm_col.rgb, 1.0);
  return out;
}

@fragment
fn fs_body(in: BodyOut) -> @location(0) vec4f {
  // Compute screen-space derivatives in uniform control flow before any discard or branch.
  let px_scale = length(fwidth(in.uv));
  let is_far = px_scale > 0.06;
  let r = length(in.uv);
  if (r > 1.35) {
    discard;
  }

  let kind = i32(round(in.meta_a.x));
  let arms = max(1.0, in.meta_a.y);
  let pitch = in.meta_a.z;
  let brightness = in.meta_a.w;

  let bar_strength = in.shape_a.x;
  let bulge_r = max(0.08, in.shape_a.y);
  let arm_spread = max(0.18, in.shape_a.z);
  let arm_noise = in.shape_a.w;

  let dust_opacity = in.shape_b.x;
  let emission_opacity = in.shape_b.y;
  let hii_density = in.shape_b.z;
  let salt = in.shape_b.w;

  let core_col = in.core_col.rgb;
  let arm_col = in.arm_col.rgb;
  let mid_col = mix(core_col, arm_col, 0.45);
  let edge_fade = smoothstep(1.34, 0.52, r);

  // Differential rotation synced with `galaxy.wgsl` (`0.14 * tanh(r / 0.14) / r`).
  var p_uv = in.uv;
  let spin = galaxy.disc_normal_spin.w;
  if (spin != 0.0 && kind <= 5) {
    let r_core = 0.14;
    let r_clamp = max(r, 0.015);
    let omega = spin * (r_core * tanh(r_clamp / r_core)) / r_clamp;
    let a = omega * galaxy.frame_info.w;
    let ca = cos(a);
    let sa = sin(a);
    p_uv = vec2f(in.uv.x * ca - in.uv.y * sa, in.uv.x * sa + in.uv.y * ca);
  }

  var rgb = vec3f(0.0);

  if (kind == 0 || kind == 1) {
    // Spiral & Barred-Spiral
    let bulge = exp(-r / (bulge_r * 0.72)) * 1.15 + exp(-pow(r / max(0.09, bulge_r * 0.35), 0.75)) * 0.65;
    let bar_uv = vec2f(p_uv.x / (0.34 + bar_strength * 0.24), p_uv.y / (0.09 + (1.0 - bar_strength) * 0.08));
    let bar = bar_strength * exp(-dot(bar_uv, bar_uv) * 2.2) * smoothstep(0.55, 0.1, r);

    let theta = atan2(p_uv.y, p_uv.x);
    var warp_n = 0.5;
    var gas_n = 0.5;
    if (is_far) {
      warp_n = fbm2(p_uv * 3.4, salt);
      gas_n = fbm2(p_uv * 5.2, salt + 7.13);
    } else {
      warp_n = fbm(p_uv * 3.4, salt);
      gas_n = fbm(p_uv * 5.2, salt + 7.13);
    }
    let warp = (warp_n - 0.5) * (0.65 + arm_noise * 2.1);
    let log_r = log(max(r, 0.045));
    let phase = theta * arms - log_r * pitch * arms + warp;

    // Soft broad spiral ridge plus continuous exponential disk so lanes never turn pitch-black.
    let ridge = pow(0.5 + 0.5 * cos(phase), 1.65 / arm_spread);
    let base_disc = exp(-r * 2.45) * smoothstep(0.03, 0.22, r);
    let arm_env = smoothstep(0.10, 0.36, r) * exp(-r * 1.75);
    let gas_fbm = 0.55 + 0.75 * gas_n;

    var dust_atten = 1.0;
    var hii = 0.0;
    if (!is_far) {
      // Absorptive dark dust hugging the inner concave side of the arms.
      let dust_phase = pow(0.5 + 0.5 * cos(phase + 0.65), 2.4);
      let dust_fbm = fbm(p_uv * 8.4, salt + 19.4);
      dust_atten = 1.0 - clamp(dust_opacity * dust_phase * dust_fbm * smoothstep(0.12, 0.35, r) * 0.72, 0.0, 0.78);

      // H-II star-forming knots along outer arms.
      let hii_noise = smoothstep(0.62, 0.86, fbm(p_uv * 11.5, salt + 31.7));
      hii = hii_density * ridge * arm_env * hii_noise * 0.9;
    }
    let hii_col = vec3f(0.95, 0.22, 0.45);

    let disc_light = (base_disc * 0.42 + ridge * arm_env * gas_fbm * (0.45 + emission_opacity * 0.85)) * dust_atten;
    let disc_col = mix(mid_col, arm_col, smoothstep(0.18, 0.78, r));

    rgb = core_col * (bulge + bar * 0.9) + disc_col * disc_light + hii_col * hii;
  } else if (kind == 2) {
    // Elliptical: smooth golden-ivory spheroidal profile
    let profile = exp(-pow(r * 2.35, 0.82)) * 1.25 + exp(-r * 5.5) * 0.65;
    rgb = mix(arm_col, core_col, smoothstep(0.7, 0.05, r)) * profile;
  } else if (kind == 3) {
    // Lenticular: bright bulge + smooth featureless disc
    let bulge = exp(-r / (bulge_r * 0.8)) * 1.2;
    let disc = exp(-r * 2.7) * 0.52 * (1.0 - dust_opacity * 0.22 * smoothstep(0.35, 0.65, r) * smoothstep(0.85, 0.65, r));
    rgb = core_col * bulge + mid_col * disc;
  } else if (kind == 4) {
    // Irregular: asymmetric clumpy star-forming clouds
    var n1 = 0.5;
    var n2 = 0.5;
    if (is_far) {
      n1 = fbm2(p_uv * 3.6, salt);
      n2 = fbm2(p_uv * 7.2 + vec2f(0.4, -0.3), salt + 11.2);
    } else {
      n1 = fbm(p_uv * 3.6, salt);
      n2 = fbm(p_uv * 7.2 + vec2f(0.4, -0.3), salt + 11.2);
    }
    let clump = smoothstep(0.34, 0.78, n1 * 0.65 + n2 * 0.35) * exp(-r * 1.85);
    let hii = smoothstep(0.65, 0.88, n2) * hii_density * exp(-r * 1.9);
    rgb = mix(core_col, arm_col, smoothstep(0.15, 0.75, r)) * clump * 1.3 + vec3f(0.95, 0.25, 0.48) * hii;
  } else if (kind == 5) {
    // Ring galaxy: warm core + luminous blue-white outer ring
    let core = exp(-r * 5.2) * 0.9;
    let ring_dist = abs(r - 0.58);
    let ring_noise = 0.65 + 0.65 * fbm(p_uv * 6.0, salt);
    let ring = exp(-(ring_dist * ring_dist) / 0.022) * ring_noise;
    rgb = core_col * core + arm_col * ring * 1.15;
  } else if (kind == 6) {
    // Intergalactic rogue star: crisp glowing point + soft halo
    let core = exp(-r * r * 36.0) * 1.6 + exp(-r * 4.5) * 0.35;
    rgb = core_col * core;
  } else if (kind == 7) {
    // Intergalactic black hole: dark shadow + luminous photon ring & accretion glow
    let shadow = smoothstep(0.16, 0.27, r);
    let photon_ring = exp(-pow((r - 0.28) / 0.09, 2.0)) * 1.5;
    let disk = exp(-r * 3.2) * 0.65 * (0.7 + 0.5 * fbm(in.uv * 4.5, salt));
    rgb = mix(core_col, arm_col, smoothstep(0.25, 0.8, r)) * (photon_ring + disk) * shadow;
  } else {
    // Intergalactic megastructure: geometric ring & radial lattice shimmer
    let outer_ring = exp(-pow((r - 0.54) / 0.08, 2.0)) * 1.2;
    let inner_core = exp(-r * r * 18.0) * 0.7;
    let angle = atan2(in.uv.y, in.uv.x);
    let spoke = pow(abs(cos(angle * 3.0)), 14.0) * smoothstep(0.15, 0.55, r) * smoothstep(0.8, 0.55, r);
    rgb = core_col * inner_core + arm_col * (outer_ring + spoke * 0.7);
  }

  return vec4f(rgb * brightness * edge_fade, 1.0);
}
