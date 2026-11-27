// Procedural continuous galaxy-body, extinction dust-lane & intergalactic object shader.
//
// Accumulated into the shared `rgba16float` HDR target before `galaxy.wgsl`'s soft-shoulder
// tone-mapping composite:
//   - `fs_body`: additive luminous continuum (bulge, bar, arms, star-forming knots, background field)
//   - `fs_dust`: premultiplied optical extinction filaments drawn *after* the 60k disc stars on
//     instance 0 so dark dust lanes naturally absorb both gas glow and starlight behind them.
//
// Expects `noise.wgsl` (`fbm`, `fbm2`, `fbm_rot`, `fbm_ridged`, `fbm_ridged2`, `value_noise`).

struct Galaxy {
  view_proj: mat4x4f,
  camera_right: vec4f,
  camera_up: vec4f,
  frame_info: vec4f,
  disc_centre_radius: vec4f,
  disc_normal_spin: vec4f,
};

@group(0) @binding(0) var<uniform> galaxy: Galaxy;
@group(1) @binding(0) var<uniform> sky_params: SkyParams;
@group(2) @binding(0) var noise_lut: texture_3d<f32>;
@group(2) @binding(1) var noise_sampler: sampler;

struct BodyOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  // x: kind code (0..8), y: armCount, z: spiralPitch, w: brightness
  @location(1) meta_a: vec4f,
  // x: barStrength, y: bulgeRadius, z: armSpread, w: armNoise
  @location(2) shape_a: vec4f,
  // x: dustOpacity, y: emissionOpacity, z: hiiDensity, w: seedSalt
  @location(3) shape_b: vec4f,
  // rgb: core color, a: edge_on view weight (0 = face-on, 1 = edge-on)
  @location(4) core_col: vec4f,
  // rgb: arm color, a: 1.0 if outside home galaxy (subject to Milky Way dust extinction)
  @location(5) arm_col: vec4f,
  @location(6) world_pos: vec3f,
  // x: horizontal disc coord (galaxy radii), y: normal height h (galaxy radii), z: bulge_lift
  @location(7) edge_coords: vec3f,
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
  // Span [-1.60, 1.60] so extended feathered spiral arms and outer haloes fade smoothly to 0 well inside the quad.
  let uv = corners[vertex_index] * 1.60;
  let kind = i32(round(center_kind.w));
  let is_home = arm_col.a < 0.0;
  let radius_units = abs(arm_col.a);

  var offset = axis_u_arms.xyz * uv.x + axis_v_pitch.xyz * uv.y;
  var edge_on = 0.0;
  var edge_coords = vec3f(uv.x, uv.y, 0.0);
  let outside_t = select(1.0, 0.0, is_home);
  if (kind == 2 || kind >= 6) {
    // Ellipticals and intergalactic point/compact anomalies face the camera directly.
    offset = (galaxy.camera_right.xyz * uv.x + galaxy.camera_up.xyz * uv.y) * radius_units;
  } else {
    // Normalise basis before crossing so float32 never overflows; smoothly expand edge-on discs
    // symmetrically along their 3D normal so oblique/edge-on views show true 3D bulge thickness.
    let c_len = length(center_kind.xyz);
    let view_dir = select(vec3f(0.0, 0.0, 1.0), -center_kind.xyz / max(c_len, 1e-6), c_len > 1e-6);
    let u_hat = axis_u_arms.xyz / max(radius_units, 1e-6);
    let v_hat = axis_v_pitch.xyz / max(radius_units, 1e-6);
    let raw_normal = cross(u_hat, v_hat);
    let n_len = length(raw_normal);
    let normal = select(vec3f(0.0, 1.0, 0.0), raw_normal / max(n_len, 1e-6), n_len > 1e-6);
    let ndv_signed = dot(view_dir, normal);
    edge_on = 1.0 - abs(ndv_signed);
    if (edge_on > 0.35) {
      let raw_horiz = cross(view_dir, normal);
      let h_len = length(raw_horiz);
      let horiz = select(u_hat, raw_horiz / max(h_len, 1e-4), h_len > 1e-4);
      let depth_axis = cross(normal, horiz);
      let x_h = dot(offset, horiz) / max(radius_units, 1e-6);
      let y_d = dot(offset, depth_axis) / max(radius_units, 1e-6);
      let base_lift = smoothstep(0.35, 0.96, edge_on) * max(0.30, shape_a.y * 1.25);
      let bulge_lift = select(base_lift, base_lift * 0.65, kind == 4);
      // Orient normal expansion to reinforce foreshortened `depth_axis` rather than cancelling/flipping around edge_on ~ 0.78.
      let lift_sign = select(-1.0, 1.0, ndv_signed < 0.0);
      offset = offset + normal * (y_d * radius_units * bulge_lift * lift_sign);
      edge_coords = vec3f(x_h, y_d * bulge_lift, bulge_lift);
    }
  }

  let world = center_kind.xyz + offset;

  var out: BodyOut;
  out.position = galaxy.view_proj * vec4f(world, 1.0);
  out.uv = uv;
  out.meta_a = vec4f(center_kind.w, axis_u_arms.w, axis_v_pitch.w, shape_b.z);
  out.shape_a = shape_a;
  out.shape_b = vec4f(shape_b.x, shape_b.y, core_col.a, shape_b.w);
  out.core_col = vec4f(core_col.rgb, edge_on);
  out.arm_col = vec4f(arm_col.rgb, outside_t);
  out.world_pos = world;
  out.edge_coords = edge_coords;
  return out;
}

struct SpiralFrame {
  p_uv: vec2f,
  flow_uv: vec2f,
  phase: f32,
  major_boost: f32,
  bar_factor: f32,
};

fn rotate_home_uv(uv: vec2f, is_home: bool) -> vec2f {
  let spin = galaxy.disc_normal_spin.w;
  if (!is_home || spin == 0.0) {
    return uv;
  }
  let omega_p = spin * 0.28;
  let a = omega_p * galaxy.frame_info.w;
  let ca = cos(a);
  let sa = sin(a);
  return vec2f(uv.x * ca - uv.y * sa, uv.x * sa + uv.y * ca);
}

// Shared rigid-pattern Lin-Shu density-wave + spiral streamline coordinates for `fs_body` and `fs_dust`.
fn eval_spiral_frame(
  uv: vec2f,
  r: f32,
  arms: f32,
  pitch: f32,
  bar_strength: f32,
  arm_noise: f32,
  salt: f32,
  is_far: bool,
  is_home: bool,
) -> SpiralFrame {
  let p_uv = rotate_home_uv(uv, is_home);

  let theta = atan2(p_uv.y, p_uv.x);
  let log_r = log(max(r, 0.045));
  let warp_n = select(fbm_rot(p_uv * 3.1, salt), fbm2(p_uv * 3.1, salt), is_far);
  let wave = 0.12 * sin(r * 10.5 + theta * 2.0);
  let warp = (warp_n - 0.5) * (0.55 + arm_noise * 1.95) + wave;

  let base_phase = theta - log_r * pitch;
  let phase = base_phase * arms + warp;

  // Major/minor arm modulation for 4-arm barred spirals: two primary arms anchored at bar ends.
  var major_boost = 1.0;
  if (arms > 3.5 && bar_strength > 0.30) {
    let pair = 0.5 + 0.5 * cos(base_phase * 2.0);
    major_boost = mix(0.62, 1.24, pair);
  }

  // Spiral-sheared 2*pi-periodic Cartesian coordinates (eliminates the atan2 +/-pi seam).
  let spiral_a = theta - log_r * pitch * 0.65;
  let flow_uv = vec2f(cos(spiral_a), sin(spiral_a)) * (0.45 + r * 2.2) + vec2f(log_r * 0.55, -log_r * 0.35);

  // Elongated galactic bar along local X with soft peanut/boxy ends seeding the primary arms.
  let bar_uv = vec2f(
    p_uv.x / (0.28 + bar_strength * 0.24),
    p_uv.y / (0.075 + (1.0 - bar_strength) * 0.065),
  );
  let bar_factor = bar_strength * exp(-dot(bar_uv, bar_uv) * 2.4) * smoothstep(0.56, 0.12, r);

  return SpiralFrame(p_uv, flow_uv, phase, major_boost, bar_factor);
}

fn blend_edge_on_disc(
  rgb: vec3f,
  silhouette: f32,
  edge_on: f32,
  edge_coords: vec3f,
  bulge_r: f32,
  dust_opacity: f32,
  core_col: vec3f,
  mid_col: vec3f,
  arm_col: vec3f,
  salt: f32,
  has_dust: bool,
) -> vec4f {
  let e_blend = smoothstep(0.62, 0.94, edge_on);
  if (e_blend <= 0.001) {
    return vec4f(rgb, silhouette);
  }
  let x_h = edge_coords.x;
  let h = edge_coords.y;
  let r_bulge_3d = length(vec2f(x_h / max(0.12, bulge_r * 1.05), h / max(0.075, bulge_r * 0.62)));
  let edge_bulge = exp(-pow(r_bulge_3d, 0.85) * 1.75) * 1.48 + exp(-r_bulge_3d * 6.8) * 0.92;
  let r_disc_edge = abs(x_h);
  let disc_h = mix(0.036, 0.058, clamp(bulge_r, 0.0, 0.5));
  let edge_tex = fbm2(vec2f(x_h * 5.0, h * 18.0), salt);
  let edge_disc = exp(-r_disc_edge * 2.05) * smoothstep(1.42, 0.45, r_disc_edge)
    * exp(-pow(h / disc_h, 2.0)) * (0.78 + 0.44 * edge_tex);
  var dust_atten = 1.0;
  if (has_dust && dust_opacity > 0.01) {
    let dust_h = disc_h * 0.46;
    let dust_warp = (fbm2(vec2f(x_h * 6.5, salt * 0.3), salt + 9.1) - 0.5) * 0.012;
    let eq_dust = dust_opacity * exp(-pow((h - dust_warp) / dust_h, 2.0))
      * smoothstep(1.22, 0.25, r_disc_edge)
      * (0.62 + 0.58 * fbm2(vec2f(x_h * 9.0, h * 24.0), salt + 17.3));
    dust_atten = 1.0 - clamp(eq_dust * 0.80, 0.0, 0.84);
  }
  let edge_col = (core_col * edge_bulge + mix(mid_col, arm_col, smoothstep(0.15, 0.78, r_disc_edge)) * edge_disc) * dust_atten;
  let edge_sil = smoothstep(1.52, 0.48, length(vec2f(x_h, h / max(0.30, edge_coords.z))));
  return vec4f(mix(rgb, edge_col, e_blend), mix(silhouette, edge_sil, e_blend));
}

@fragment
fn fs_body(in: BodyOut) -> @location(0) vec4f {
  // Compute screen-space derivatives in uniform control flow before any discard or branch.
  let px_scale = length(fwidth(in.uv));
  let far_blend = smoothstep(0.035, 0.095, px_scale);
  let is_far = px_scale > 0.095;
  let r = length(in.uv);
  if (r > 1.58) {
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
  let edge_on = in.core_col.a;
  let arm_col = in.arm_col.rgb;
  let is_home = in.arm_col.a < 0.5;
  let mid_col = mix(core_col, arm_col, 0.42);
  var silhouette = smoothstep(1.56, 0.46, r);
  let p_uv = select(in.uv, rotate_home_uv(in.uv, is_home), kind <= 5);

  var rgb = vec3f(0.0);

  if (kind == 0 || kind == 1) {
    // Spiral & Barred-Spiral
    let sf = eval_spiral_frame(in.uv, r, arms, pitch, bar_strength, arm_noise, salt, is_far, is_home);

    // Centrally peaked Sérsic bulge + compact nuclear cluster (eliminates the empty center hole)
    // plus a 3D spheroidal bulge bloom when tilted toward edge-on.
    let sersic_bulge = exp(-pow(r / max(0.06, bulge_r * 0.52), 0.74)) * 1.42;
    let nuclear_core = exp(-r * 20.0) * 1.15;
    let tilt_bulge = edge_on * exp(-pow(r / max(0.10, bulge_r * 0.78), 1.35)) * 0.52;
    let bulge = sersic_bulge + nuclear_core + tilt_bulge;

    // Multi-tier spiral ridges + radial envelope + base continuum disc with organic feathered outer tips
    let asym_n = fbm2(sf.p_uv * 1.65 + vec2f(0.3, -0.4), salt + 5.1);
    let r_warp = (asym_n - 0.5) * 0.28;
    let ridge_core = pow(0.5 + 0.5 * cos(sf.phase), 2.15 / arm_spread) * sf.major_boost;
    let ridge_halo = pow(0.5 + 0.5 * cos(sf.phase), 1.05 / arm_spread) * sf.major_boost;
    let base_disc = exp(-r * 3.10) * smoothstep(0.02, 0.18, r) * smoothstep(1.06 + r_warp, 0.34, r);
    let arm_env = smoothstep(0.08, 0.26, r) * exp(-r * 1.52) * smoothstep(1.42 + r_warp + ridge_halo * 0.22, 0.44, r);
    silhouette = 1.0;

    let gas_n = fbm2(sf.p_uv * 4.8, salt + 7.13);
    var cloud_fbm = 0.55 + 0.75 * gas_n;
    var fil_ridge = 0.50;
    var spur_ridge = 0.0;
    var hii = 0.0;
    var ob_clusters = 0.0;
    if (!is_far) {
      let detail_w = 1.0 - far_blend;
      let cloud_n = fbm_rot(sf.p_uv * 4.2 + sf.flow_uv * 0.35, salt + 7.13);
      fil_ridge = fbm_ridged(vec2f(sf.flow_uv.x * 1.45, sf.flow_uv.y * 2.1), salt + 13.4);
      let near_cloud = 0.42 + 0.55 * cloud_n + 0.48 * fil_ridge;
      cloud_fbm = mix(near_cloud, cloud_fbm, far_blend);

      // Delicate star-forming feather spurs trailing outward on the convex side of major arms.
      let spur_phase = pow(0.5 + 0.5 * cos(sf.phase - 0.85), 2.6);
      let spur_noise = fbm_ridged2(sf.p_uv * 11.5 + sf.flow_uv * 0.4, salt + 27.1);
      spur_ridge = spur_phase * spur_noise * 0.55 * detail_w;

      // Compact luminous rose-magenta H-II nebular knots along spiral shock crests.
      let hii_cell = fbm_rot(sf.p_uv * 13.5 + sf.flow_uv * 0.25, salt + 31.7);
      let hii_mask = smoothstep(0.58, 0.82, hii_cell) * smoothstep(0.42, 0.78, fil_ridge);
      hii = hii_density * (ridge_core + spur_ridge * 0.5) * arm_env * hii_mask * 1.10 * detail_w;

      // Crisp young OB star clusters tracing brightest shock fronts.
      let ob_noise = fbm_rot(sf.p_uv * 18.0, salt + 43.2);
      ob_clusters = ridge_core * arm_env * smoothstep(0.60, 0.84, ob_noise) * 0.65 * detail_w;
    }

    let hii_col = vec3f(0.98, 0.22, 0.50);
    let ob_col = mix(arm_col, vec3f(0.90, 0.96, 1.0), 0.58);

    let disc_glow = base_disc * 0.36
      + (ridge_halo * 0.38 + ridge_core * 0.72 + spur_ridge * 0.45) * arm_env * cloud_fbm * (0.48 + emission_opacity * 0.82);
    let disc_col = mix(mid_col, arm_col, smoothstep(0.16, 0.76, r));

    rgb = core_col * (bulge + sf.bar_factor * 1.08)
      + disc_col * disc_glow
      + ob_col * ob_clusters
      + hii_col * hii;
    let inline_dust_w = max(far_blend, in.arm_col.a);
    if (inline_dust_w > 0.01) {
      // Smoothly crossfade inline spiral dust extinction as `fs_dust` fades out, and keep it
      // continuously present on approached external galaxies right up to rebase.
      let far_dust = pow(0.5 + 0.5 * cos(sf.phase + 0.58), 2.1) * dust_opacity
        * smoothstep(0.12, 0.30, r) * exp(-r * 1.35);
      rgb = rgb * (1.0 - clamp(far_dust * 0.54 * inline_dust_w, 0.0, 0.54));
    }
    let edge_res = blend_edge_on_disc(rgb, silhouette, edge_on, in.edge_coords, bulge_r, dust_opacity, core_col, mid_col, arm_col, salt, true);
    rgb = edge_res.rgb;
    silhouette = edge_res.a;
  } else if (kind == 2) {
    // Elliptical: golden-ivory de Vaucouleurs triaxial profile with soft outer tail
    let ell_q = 0.62 + 0.34 * fract(salt * 0.37);
    let rot_a = salt * 0.618;
    let ec = cos(rot_a);
    let es = sin(rot_a);
    let e_uv = vec2f(in.uv.x * ec - in.uv.y * es, (in.uv.x * es + in.uv.y * ec) / ell_q);
    let re = length(e_uv);
    let profile = exp(-pow(re * 2.25, 0.78)) * 1.32 + exp(-re * 6.5) * 0.75;
    silhouette = smoothstep(1.56, 0.32, r);
    rgb = mix(arm_col, core_col, smoothstep(0.72, 0.04, re)) * profile;
  } else if (kind == 3) {
    // Lenticular: luminous central bulge + smooth featureless inner/outer disc
    let bulge = exp(-pow(r / max(0.08, bulge_r * 0.62), 0.80)) * 1.35 + exp(-r * 16.0) * 0.8;
    let disc = exp(-r * 2.65) * 0.54;
    silhouette = smoothstep(1.42, 0.34, r);
    rgb = core_col * bulge + mid_col * disc;
    if (is_far && dust_opacity > 0.05) {
      let far_ring_dust = smoothstep(0.28, 0.54, r) * smoothstep(0.88, 0.58, r) * dust_opacity * 0.28;
      rgb = rgb * (1.0 - clamp(far_ring_dust, 0.0, 0.35));
    }
    let edge_res = blend_edge_on_disc(rgb, silhouette, edge_on, in.edge_coords, bulge_r, dust_opacity, core_col, mid_col, arm_col, salt, dust_opacity > 0.05);
    rgb = edge_res.rgb;
    silhouette = edge_res.a;
  } else if (kind == 4) {
    // Irregular: asymmetric filamentary star-forming starburst clouds with warped 3D puff silhouette
    var n1 = 0.5;
    var n2 = 0.5;
    if (is_far) {
      n1 = fbm2(p_uv * 3.6, salt);
      n2 = fbm2(p_uv * 7.2 + vec2f(0.4, -0.3), salt + 11.2);
    } else {
      n1 = fbm_rot(p_uv * 3.6, salt);
      n2 = fbm_ridged(p_uv * 6.8 + vec2f(0.4, -0.3), salt + 11.2);
    }
    silhouette = smoothstep(1.48 + (n1 - 0.5) * 0.36, 0.32, r);
    let clump = smoothstep(0.30, 0.76, n1 * 0.62 + n2 * 0.38) * exp(-r * 1.80);
    let hii = smoothstep(0.60, 0.86, n2) * hii_density * exp(-r * 1.85);
    rgb = mix(core_col, arm_col, smoothstep(0.15, 0.75, r)) * clump * 1.35 + vec3f(0.98, 0.24, 0.50) * hii;
    let e_blend_irr = smoothstep(0.62, 0.94, edge_on);
    if (e_blend_irr > 0.001) {
      let edge_sil = smoothstep(1.52, 0.48, length(vec2f(in.edge_coords.x, in.edge_coords.y / max(0.24, in.edge_coords.z))));
      silhouette = mix(silhouette, edge_sil, e_blend_irr);
    }
  } else if (kind == 5) {
    // Ring galaxy: warm central bulge + luminous noise-warped filamentary blue-white outer ring
    let core = exp(-r * 5.0) * 1.05;
    let warp_r = (fbm2(p_uv * 2.8, salt + 3.1) - 0.5) * 0.09;
    let ring_dist = abs(r + warp_r - 0.58);
    let ring_noise = select(0.65 + 0.65 * fbm2(p_uv * 5.5, salt), 0.52 + 0.78 * fbm_ridged(p_uv * 5.8, salt), !is_far);
    let ring = exp(-(ring_dist * ring_dist) / 0.022) * ring_noise;
    silhouette = smoothstep(1.44, 0.42, r);
    rgb = core_col * core + arm_col * ring * 1.18;
    let edge_res = blend_edge_on_disc(rgb, silhouette, edge_on, in.edge_coords, bulge_r, dust_opacity, core_col, mid_col, arm_col, salt, false);
    rgb = edge_res.rgb;
    silhouette = edge_res.a;
  } else if (kind == 6) {
    // Intergalactic rogue star: crisp glowing point + soft halo
    silhouette = smoothstep(1.40, 0.55, r);
    let core = exp(-r * r * 36.0) * 1.6 + exp(-r * 4.5) * 0.35;
    rgb = core_col * core;
  } else if (kind == 7) {
    // Intergalactic black hole: dark shadow + luminous photon ring & accretion glow
    silhouette = smoothstep(1.40, 0.55, r);
    let shadow = smoothstep(0.16, 0.27, r);
    let photon_ring = exp(-pow((r - 0.28) / 0.09, 2.0)) * 1.5;
    let disk = exp(-r * 3.2) * 0.65 * (0.7 + 0.5 * fbm2(in.uv * 4.5, salt));
    rgb = mix(core_col, arm_col, smoothstep(0.25, 0.8, r)) * (photon_ring + disk) * shadow;
  } else {
    // Intergalactic megastructure: geometric ring & radial lattice shimmer
    silhouette = smoothstep(1.40, 0.55, r);
    let outer_ring = exp(-pow((r - 0.54) / 0.08, 2.0)) * 1.2;
    let inner_core = exp(-r * r * 18.0) * 0.7;
    let angle = atan2(in.uv.y, in.uv.x);
    let spoke = pow(abs(cos(angle * 3.0)), 14.0) * smoothstep(0.15, 0.55, r) * smoothstep(0.8, 0.55, r);
    rgb = core_col * inner_core + arm_col * (outer_ring + spoke * 0.7);
  }

  var out_rgb = rgb * brightness * silhouette;
  if (in.arm_col.a > 0.02 && sky_params.cam_forward.w > 0.001) {
    let w_len = length(in.world_pos);
    if (w_len > 1e-9) {
      let mw_trans = eval_milky_way_dust_trans(in.world_pos / w_len, 10.0, sky_params, noise_lut, noise_sampler);
      out_rgb = out_rgb * mix(vec3f(1.0), mw_trans, in.arm_col.a);
    }
  }
  return vec4f(out_rgb, 1.0);
}

// Optical extinction dust-lane pass for resolved disc galaxies (`kind` 0, 1, 3):
// Drawn in premultiplied-alpha mode *after* the 60k disc stars so dark dust lanes attenuate
// both continuous galactic gas/bar light and stars behind them.
@fragment
fn fs_dust(in: BodyOut) -> @location(0) vec4f {
  // Screen-space derivative MUST run in uniform control flow before any discard.
  let px_scale = length(fwidth(in.uv));
  let far_blend = smoothstep(0.035, 0.095, px_scale);
  let r = length(in.uv);
  let kind = i32(round(in.meta_a.x));
  if (r > 1.54 || far_blend >= 0.99 || (kind != 0 && kind != 1 && kind != 3)) {
    discard;
  }

  let dust_opacity = in.shape_b.x;
  let brightness = in.meta_a.w;
  if (dust_opacity <= 0.01 || brightness <= 0.005) {
    discard;
  }

  let arms = max(1.0, in.meta_a.y);
  let pitch = in.meta_a.z;
  let bar_strength = in.shape_a.x;
  let arm_noise = in.shape_a.w;
  let salt = in.shape_b.w;
  let edge_fade = smoothstep(1.42, 0.44, r);
  let is_home = in.arm_col.a < 0.5;
  let e_blend = smoothstep(0.62, 0.94, in.core_col.a);

  var dust_density = 0.0;

  if (kind == 3) {
    // Lenticular: subtle outer dust ring silhouette
    dust_density = 0.24 * smoothstep(0.32, 0.58, r) * smoothstep(0.88, 0.62, r) * fbm_ridged(in.uv * 5.2, salt + 19.4);
  } else {
    let sf = eval_spiral_frame(in.uv, r, arms, pitch, bar_strength, arm_noise, salt, false, is_home);

    // 1. Primary concave inner-arm molecular dust lanes hugging compressed spiral shocks
    let inner_lane = pow(0.5 + 0.5 * cos(sf.phase + 0.58), 2.35) * sf.major_boost;
    let shear_fil = fbm_ridged(vec2f(sf.flow_uv.x * 1.85, sf.flow_uv.y * 2.85), salt + 19.4);
    let fine_fil = fbm_ridged(vec2f(sf.flow_uv.x * 3.6 + 2.1, sf.flow_uv.y * 5.1), salt + 37.9);
    let primary_dust = inner_lane * (0.48 * shear_fil + 0.52 * fine_fil) * smoothstep(0.11, 0.30, r);

    // 2. Feathery secondary dust spurs crossing inter-arm gaps
    let cross_spurs = pow(0.5 + 0.5 * cos(sf.phase - 0.55), 1.6) * fine_fil * smoothstep(0.18, 0.40, r) * 0.34;

    // 3. Curved bar-leading dust lanes winding into the nuclear ring
    let bar_lane_y = abs(sf.p_uv.y - tanh(sf.p_uv.x * 18.0) * 0.038);
    let bar_dust = bar_strength * exp(-pow(bar_lane_y / 0.032, 2.0))
      * smoothstep(0.05, 0.14, r) * smoothstep(0.38, 0.18, r) * (0.45 + 0.55 * shear_fil) * 0.55;

    dust_density = (primary_dust + cross_spurs) * exp(-r * 0.95) + bar_dust;
  }

  let dust_alpha = clamp(
    dust_density * dust_opacity * clamp(brightness, 0.0, 1.0) * edge_fade * (1.0 - far_blend) * (1.0 - e_blend),
    0.0,
    0.74,
  );
  if (dust_alpha <= 0.004) {
    discard;
  }

  // Warm carbonaceous dust scatter (subtle backlit brown-amber hint, never pitch-black voids)
  let warm_dust = vec3f(0.020, 0.010, 0.007);
  return vec4f(warm_dust * dust_alpha, dust_alpha);
}
