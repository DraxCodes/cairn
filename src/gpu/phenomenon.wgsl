// Unified procedural 3D phenomenon shader for v2 non-galaxy scenes:
//   0 = nebula (12 morphologies via 3D compute LUT + single-scattering ionized rim lighting)
//   1 = black-hole (Schwarzschild curved-ray geodesic lensing + relativistic Doppler beaming + jets)
//   2 = supernova remnant (tangled 3D LUT shock filaments + pulsar wind core)
//   3 = rogue-star, 4 = megastructure, 5 = rogue-planet.
//
// Expects `noise.wgsl` (`fbm`, `fbm3`, `value_noise3`) to be prepended at compile time and
// `noise3d-lut.wgsl` 128³ 3D volume texture bound at group(1) binding(0..1).

struct PhenomenonParams {
  view_proj: mat4x4f,
  camera_pos_radius: vec4f,
  camera_right_kind: vec4f,
  camera_up_subkind: vec4f,
  params_a: vec4f,
  params_b: vec4f,
  color_a: vec4f,
  color_b: vec4f,
  color_c: vec4f,
};

@group(0) @binding(0) var<uniform> phenom: PhenomenonParams;
@group(1) @binding(0) var noise_lut: texture_3d<f32>;
@group(1) @binding(1) var noise_sampler: sampler;

struct PhenomOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) world_pos: vec3f,
};

@vertex
fn vs_phenomenon(@builtin(vertex_index) vertex_index: u32) -> PhenomOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let kind = i32(round(phenom.camera_right_kind.w));
  let uv_span = select(2.4, 2.85, kind == 1);
  let uv = corners[vertex_index] * uv_span;
  let r = phenom.camera_pos_radius.w;
  let right = phenom.camera_right_kind.xyz;
  let up = phenom.camera_up_subkind.xyz;
  let cam_dist_units = length(phenom.camera_pos_radius.xyz) / max(r, 1e-6);

  var world_pos = vec3f(0.0);
  if ((kind == 0 || kind == 2) && cam_dist_units < 1.85) {
    // When immersed inside a nebula or supernova remnant, project onto a close camera-aligned
    // screen plane so the camera can orbit 360° through volumetric clouds without clipping.
    let fwd = normalize(cross(up, right));
    world_pos = fwd * (0.25 * r) + right * (uv.x * r * 0.58) + up * (uv.y * r * 0.58);
  } else {
    let center_rel = -phenom.camera_pos_radius.xyz;
    world_pos = center_rel + right * (uv.x * r) + up * (uv.y * r);
  }

  var out: PhenomOut;
  out.position = phenom.view_proj * vec4f(world_pos, 1.0);
  out.uv = uv;
  out.world_pos = world_pos;
  return out;
}

fn intersect_sphere(ro: vec3f, rd: vec3f, rad: f32) -> vec2f {
  let b = dot(ro, rd);
  let c = dot(ro, ro) - rad * rad;
  let h = b * b - c;
  if (h < 0.0) {
    return vec2f(1.0, -1.0);
  }
  let s = sqrt(h);
  return vec2f(-b - s, -b + s);
}

fn rotate_tilt_x(p: vec3f, angle: f32) -> vec3f {
  let c = cos(angle);
  let s = sin(angle);
  return vec3f(p.x, p.y * c - p.z * s, p.y * s + p.z * c);
}

fn ign(frag_xy: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(frag_xy, vec2f(0.06711056, 0.00583715))));
}

// Filmic highlight roll-off so intense ionized rims & Doppler accretion beams stay photographic.
fn tonemap_phenom(c: vec3f) -> vec3f {
  let mapped = (c * (2.51 * c + vec3f(0.03))) / (c * (2.43 * c + vec3f(0.59)) + vec3f(0.14));
  let peak = max(c.r, max(c.g, c.b));
  return mix(c, clamp(mapped, vec3f(0.0), vec3f(1.0)), smoothstep(0.55, 1.85, peak));
}

fn sample_lut(p: vec3f, salt: f32) -> vec4f {
  let s_off = vec3f(salt * 0.173, salt * 0.317, salt * 0.491);
  return textureSampleLevel(noise_lut, noise_sampler, p * 0.44 + s_off, 0.0);
}

struct NebulaSample {
  emit: f32,
  dust: f32,
  fil: f32,
  wall: f32,
};

fn eval_nebula_sample(
  p: vec3f,
  r: f32,
  subkind: i32,
  cavity: f32,
  gas_density: f32,
  dust_density: f32,
  noise_scale: f32,
  warp_strength: f32,
  time: f32,
  salt: f32,
  high_detail: bool,
) -> NebulaSample {
  let warp_t = sample_lut(p * 0.55 + vec3f(time * 0.015, 0.0, -time * 0.012), salt);
  let warp = (warp_t.rgb - vec3f(0.5)) * (warp_strength * 0.72);
  let q = p * (noise_scale * 0.28) + warp;
  let lut = sample_lut(q, salt + 11.7);
  var lut_hi = lut;
  if (high_detail) {
    lut_hi = sample_lut(q * 2.15 + vec3f(0.37, 0.19, 0.53), salt + 29.3);
  }

  // Packed LUT channels: r=cloud_fbm, g=worley_billow, b=ridged_fil, a=detail_turb
  let cloud = lut.r * 0.60 + lut_hi.a * 0.40;
  let billow = lut.g * 0.62 + lut_hi.g * 0.38;
  let fil = lut.b * 0.55 + lut_hi.b * 0.45;

  var emit = 0.0;
  var dust = 0.0;
  var wall = smoothstep(0.40, 0.80, billow);

  if (subkind == 1) {
    // Eagle-style Pillars of Creation: 3 tilted towering dust columns rising from a base cloud
    let base_cloud = smoothstep(0.10, -0.55, p.y) * smoothstep(1.35, 0.45, r) * billow;
    let tip_warp = vec2f(lut.r - 0.5, lut.a - 0.5) * 0.18;

    let py0 = clamp((p.y + 0.55) / 1.28, 0.0, 1.0);
    let d0 = length(p.xz + tip_warp - vec2f(-0.34 + py0 * 0.10, 0.10));
    let pil0 = smoothstep(0.24 - py0 * 0.13, 0.04, d0) * smoothstep(-0.62, -0.35, p.y) * smoothstep(0.76, 0.46, p.y);

    let py1 = clamp((p.y + 0.55) / 1.12, 0.0, 1.0);
    let d1 = length(p.xz + tip_warp - vec2f(0.06 + py1 * 0.06, -0.18));
    let pil1 = smoothstep(0.21 - py1 * 0.11, 0.03, d1) * smoothstep(-0.62, -0.35, p.y) * smoothstep(0.60, 0.34, p.y);

    let py2 = clamp((p.y + 0.55) / 0.96, 0.0, 1.0);
    let d2 = length(p.xz + tip_warp - vec2f(0.36 - py2 * 0.05, 0.16));
    let pil2 = smoothstep(0.18 - py2 * 0.09, 0.03, d2) * smoothstep(-0.62, -0.35, p.y) * smoothstep(0.45, 0.22, p.y);

    let pillars = max(pil0, max(pil1, pil2));
    let sculpt = pillars * (0.45 + 0.85 * billow);
    let bg_haze = smoothstep(1.62, 0.35, r) * smoothstep(0.25, 0.85, cloud) * 0.28;
    emit = (sculpt * 1.15 + base_cloud * 0.72 + bg_haze) * gas_density;
    dust = (sculpt * 1.45 + base_cloud * 0.55) * dust_density;
    wall = max(wall, smoothstep(0.25, 0.72, sculpt));
  } else if (subkind == 2 || subkind == 10) {
    // Planetary / Cat's Eye: crisp glowing ionized shell with rim knots & subtle inner rings
    let shell_r = clamp(cavity + 0.52, 0.55, 0.98);
    let shell = exp(-pow((r - shell_r) / 0.16, 2.0));
    let inner = exp(-pow((r - shell_r * 0.58) / 0.11, 2.0)) * select(0.25, 0.75, subkind == 10);
    let knots = 0.45 + 0.85 * fil;
    emit = (shell + inner) * knots * gas_density * 1.55;
    dust = shell * smoothstep(0.45, 0.82, cloud) * dust_density * 0.35;
  } else if (subkind == 3) {
    // Bipolar Butterfly / Hourglass: pinched dark equatorial torus + twin expanding lobes
    let rho = length(p.xz);
    let waist_r = 0.16 + abs(p.y) * 0.62;
    let lobe = exp(-pow(rho / waist_r - 0.52, 2.0) * 2.8) * smoothstep(0.06, 0.28, abs(p.y)) * smoothstep(1.58, 0.55, r);
    let striation = 0.42 + 0.88 * fil;
    let eq_torus = exp(-pow(p.y / 0.14, 2.0)) * exp(-pow((rho - 0.34) / 0.16, 2.0));
    emit = lobe * striation * gas_density * 1.55;
    dust = (eq_torus * 1.35 + lobe * 0.25 * lut_hi.a) * dust_density;
  } else if (subkind == 4 || subkind == 6) {
    // Filament (Veil) & Crab: sweeping shocked gossamer webs + turbulent synchrotron core
    let outer_mask = smoothstep(1.64, 0.35, r) * smoothstep(cavity * 0.35, cavity + 0.32, r);
    let web = pow(fil, 1.35) * 1.35 + smoothstep(0.48, 0.82, billow) * 0.32;
    let core_synch = select(0.0, exp(-r * 2.4) * (0.4 + 0.6 * cloud) * 0.75, subkind == 6);
    emit = (outer_mask * web + core_synch) * gas_density * 1.25;
    dust = outer_mask * smoothstep(0.55, 0.88, lut_hi.a) * dust_density * 0.42;
  } else if (subkind == 7 || subkind == 8) {
    // Horsehead / Hand of God: sculpted dark dust silhouette carving through bright emission wall
    let outer = smoothstep(1.62, 0.42, r);
    let backdrop = exp(-pow((p.z + 0.15) / 0.55, 2.0)) * outer * (0.45 + 0.70 * cloud);
    let col_r = length(p.xz - vec2f(0.05 * sin(p.y * 2.5), 0.18));
    let trunk = smoothstep(0.32 - p.y * 0.08, 0.04, col_r) * smoothstep(-0.75, -0.25, p.y) * smoothstep(0.62, 0.18, p.y) * (0.55 + 0.65 * billow);
    emit = (backdrop + trunk * 0.32) * gas_density * 1.35;
    dust = (trunk * 1.65 + outer * smoothstep(0.58, 0.85, cloud) * 0.35) * dust_density;
  } else if (subkind == 9) {
    // Rosette: wind-blown wide inner hollow cavity encircled by sculpted Worley gas petals
    let bowl = smoothstep(cavity + 0.12, cavity + 0.46, r) * smoothstep(1.62, 0.58, r);
    let petals = smoothstep(0.28, 0.76, billow * 0.62 + fil * 0.38);
    emit = bowl * petals * gas_density * 1.55;
    dust = bowl * smoothstep(0.46, 0.82, lut.r) * dust_density * 0.85;
  } else if (subkind == 5 || subkind == 11) {
    // Reflection (Pleiades) & Witch Head: swept laminar striated dust veils scattering starlight
    let outer = smoothstep(1.62, 0.32, r);
    let veil = smoothstep(0.26, 0.74, cloud * 0.58 + fil * 0.42);
    let drift_band = 0.55 + 0.45 * sin(p.x * 3.8 + p.y * 2.2 + lut.r * 5.0);
    emit = outer * veil * drift_band * gas_density * 1.25;
    dust = outer * smoothstep(0.50, 0.86, lut_hi.r) * dust_density * 0.48;
  } else {
    // 0 = Diffuse (Orion M42, Carina, Lagoon): crisp translucent ionized cavity + shocked walls + dark dust ribbons
    let radial = smoothstep(1.66, 0.42, r) * smoothstep(cavity * 0.52, cavity + 0.34, r);
    let carved = smoothstep(0.42, 0.80, billow * 0.60 + cloud * 0.40);
    let shock_ridge = pow(fil, 1.85) * 0.68;
    emit = (carved * 0.92 + shock_ridge) * radial * gas_density * 1.15;
    dust = smoothstep(0.46, 0.78, cloud * 0.50 + lut_hi.a * 0.50) * radial * dust_density * 1.45;
  }

  return NebulaSample(emit, dust, fil, wall);
}

fn render_nebula(ro: vec3f, rd: vec3f, frag_xy: vec2f, opacity: f32) -> vec4f {
  let hit = intersect_sphere(ro, rd, 1.70);
  if (hit.y < 0.0 || hit.x > hit.y) {
    return vec4f(0.0);
  }
  let t_start = max(0.0, hit.x);
  let t_end = hit.y;
  let cam_dist = length(ro);
  let steps = select(select(32, 22, cam_dist > 3.5), 12, cam_dist > 10.0 || opacity < 0.25);
  let high_detail = cam_dist <= 8.0 && opacity >= 0.35;
  let dt = (t_end - t_start) / f32(steps);
  let jitter = ign(frag_xy);

  let subkind = i32(round(phenom.camera_up_subkind.w));
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let cavity = clamp(phenom.params_a.z, 0.05, 0.65);
  let gas_density = phenom.params_a.w;
  let dust_density = phenom.params_b.x;
  let noise_scale = max(1.0, phenom.params_b.y);
  let warp_strength = phenom.params_b.z;

  // Gradually thin nebular emission & dust when entering deep inside (`cam_dist < 2.35 R`) so
  // flying through the interior reveals translucent glowing curtains & Trapezium stars instead
  // of an opaque white/pastel washout wall.
  let exterior_t = smoothstep(0.20, 2.35, cam_dist);
  let interior_density = mix(0.20, 1.0, exterior_t);
  let interior_dust = mix(0.32, 1.0, exterior_t);

  var accum = vec3f(0.0);
  var transmit = 1.0;

  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let near_fade = smoothstep(0.08, 0.72, t);
    if (near_fade <= 0.002) {
      continue;
    }
    let p = ro + rd * t;
    let r = length(p);

    let s = eval_nebula_sample(
      p, r, subkind, cavity, gas_density, dust_density,
      noise_scale, warp_strength, time, salt, high_detail,
    );

    if (s.emit > 0.004 || s.dust > 0.004) {
      let col_t = clamp((r - cavity) / max(0.28, 1.32 - cavity), 0.0, 1.0);
      let base_col = select(
        mix(phenom.color_b.rgb, phenom.color_c.rgb, (col_t - 0.5) * 2.0),
        mix(phenom.color_a.rgb, phenom.color_b.rgb, col_t * 2.0),
        col_t < 0.5,
      );

      // Single directional ionizing-light scatter + photoevaporative rim edge highlight
      var shadow_t = 0.72;
      var rim_boost = 0.0;
      if (high_detail && (s.emit > 0.025 || s.dust > 0.04)) {
        let light_dir = select(
          select(vec3f(0.0, 1.0, 0.0), -p / max(r, 1e-4), r > 0.05),
          normalize(vec3f(0.14, 0.96, 0.22)),
          subkind == 1,
        );
        let lp = p + light_dir * 0.16;
        let sl = eval_nebula_sample(
          lp, length(lp), subkind, cavity, gas_density, dust_density,
          noise_scale, warp_strength, time, salt, false,
        );
        shadow_t = exp(-(sl.emit * 0.50 + sl.dust * 1.55));
        rim_boost = clamp((s.emit + s.dust * 0.5 - sl.emit - sl.dust * 0.5) * 1.55, 0.0, 0.95);
      }

      // Dust absorbs emitted gas strongly (`exp(-s.dust)`), carving crisp dark structural lanes.
      let dust_screen = exp(-s.dust * 0.85 * interior_dust);
      let ionized_rim = mix(phenom.color_a.rgb, vec3f(0.95, 0.98, 1.0), 0.28) * (rim_boost + pow(s.fil, 1.6) * 0.28) * shadow_t;
      let scatter_col = (base_col * (0.28 + 0.95 * shadow_t) + ionized_rim * 0.90) * dust_screen;

      let sigma_e = s.emit * 1.15 * interior_density * near_fade;
      let sigma_d = s.dust * 1.95 * interior_dust * near_fade;
      let step_ext = sigma_e * 0.65 + sigma_d;
      let step_a = 1.0 - exp(-sigma_e * dt);
      accum = accum + transmit * scatter_col * step_a;
      transmit = transmit * exp(-step_ext * dt);
      if (transmit < 0.015) {
        break;
      }
    }
  }

  // Forward-only cavity glow: fades out cleanly once inside so the center never blows out white.
  let t_core = max(0.0, -dot(ro, rd));
  let core_dist = length(ro + rd * t_core);
  let is_planetary = subkind == 2 || subkind == 10;
  let core_sharpness = select(7.5, 22.0, is_planetary);
  let core_fade = smoothstep(0.45, 2.0, cam_dist);
  let core_glow = exp(-core_dist * core_dist * core_sharpness) * select(0.16, 0.70, is_planetary) * core_fade;
  accum = (accum + phenom.color_a.rgb * core_glow * transmit) * mix(0.68, 1.0, exterior_t);

  let alpha = min(clamp(1.0 - transmit + core_glow * 0.35, 0.0, 1.0), mix(0.62, 1.0, exterior_t));
  return vec4f(tonemap_phenom(accum), alpha);
}

// Evaluate one equatorial crossing of the black-hole accretion disc at `hit_p`.
fn sample_accretion_crossing(
  hit_p: vec3f,
  ray_dir: vec3f,
  r_s: f32,
  r_in: f32,
  r_out: f32,
  subkind: i32,
  spin: f32,
  accretion_opacity: f32,
  time: f32,
  salt: f32,
) -> vec4f {
  let rad = length(hit_p.xz);
  if (rad < r_in || rad > r_out) {
    return vec4f(0.0);
  }

  let theta = atan2(hit_p.z, hit_p.x);
  // Differentially sheared Keplerian plasma streamlines
  let omega_shear = 4.2 / sqrt(max(rad, r_in));
  let spin_rate = 0.45 + 0.50 * spin;
  let ang = theta + omega_shear - time * spin_rate * 0.52;
  let swirl_p = vec3f(
    cos(ang) * (rad * 0.44),
    rad * 0.58 - time * 0.04,
    sin(ang) * (rad * 0.44),
  );
  let lut = sample_lut(swirl_p * 1.45, salt + 3.1);
  let lut_fine = sample_lut(swirl_p * 3.1 + vec3f(0.23, 0.41, 0.17), salt + 17.9);

  let concentric = 0.42 + 0.58 * sin(rad * 28.0 + lut.r * 5.2 - time * 1.15);
  var spiral_fil = smoothstep(0.24, 0.82, mix(lut.b, lut.r, 0.38) * 0.65 + lut_fine.b * 0.35);
  spiral_fil = pow(spiral_fil, 1.25);
  var radial_env = smoothstep(r_in, r_in + 0.11, rad) * smoothstep(r_out, r_out * 0.42, rad);

  if (subkind == 2) {
    // Sgr A*: dimmer, more turbulent patchy magnetized plasma torus
    spiral_fil = smoothstep(0.30, 0.84, lut.g * 0.55 + lut_fine.b * 0.45);
  } else if (subkind == 3) {
    // Tidal disruption: asymmetric eccentric spiral tail
    let ecc = 0.65 + 0.45 * cos(theta - 0.9 - rad * 1.6);
    radial_env = radial_env * ecc;
  }

  // Relativistic Doppler beaming (approaching plasma beams brighter & shifts hotter blue-white;
  // receding side dims and shifts deeper red-amber) + inner gravitational redshift near ISCO.
  let tangent = normalize(vec3f(-hit_p.z, 0.0, hit_p.x));
  let beta = clamp(0.48 / sqrt(max(rad / r_in, 1.0)), 0.0, 0.62);
  let doppler = clamp(1.0 + beta * dot(-ray_dir, tangent), 0.38, 2.25);
  let beaming = pow(doppler, 2.35);
  let grav_red = sqrt(clamp(1.0 - r_s / max(rad, r_s * 1.05), 0.06, 1.0));

  let rad_t = clamp((rad - r_in) / max(0.2, r_out - r_in), 0.0, 1.0);
  var tint = mix(phenom.color_a.rgb, phenom.color_b.rgb, pow(rad_t, 0.72));
  // Approaching side blue/white hot shift; receding side amber-red shift
  let approach_t = clamp((doppler - 1.0) * 1.1, 0.0, 1.0);
  let recede_t = clamp((1.0 - doppler) * 1.4, 0.0, 1.0);
  tint = mix(tint, vec3f(0.88, 0.95, 1.0), approach_t * 0.42);
  tint = mix(tint, vec3f(0.82, 0.22, 0.06), recede_t * 0.48);

  let style_boost = select(1.15, 1.45, subkind == 1);
  let intensity = radial_env * (0.28 + 1.05 * spiral_fil * concentric) * beaming * grav_red * accretion_opacity * style_boost;
  let alpha = clamp(radial_env * (0.22 + 0.78 * spiral_fil) * accretion_opacity, 0.0, 0.90);
  return vec4f(tint * intensity, alpha);
}

fn render_black_hole(ro: vec3f, rd: vec3f) -> vec4f {
  let subkind = i32(round(phenom.camera_up_subkind.w));
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let spin = clamp(phenom.params_a.z, 0.0, 0.999);
  let accretion_opacity = phenom.params_a.w;
  let jet_strength = phenom.params_b.x;
  let inc = phenom.params_b.y;
  let disk_r = clamp(phenom.params_b.z * 0.28, 1.35, 2.25);

  let ro_t = rotate_tilt_x(ro, -inc);
  let rd_t = normalize(rotate_tilt_x(rd, -inc));

  let r_s = 0.24;
  let r_ph = 0.36;
  let r_in = 0.42;

  // Advance ray onto the strong-gravity bounding sphere if camera is far out
  var p = ro_t;
  let r0 = length(p);
  if (r0 > 4.2) {
    let outer = intersect_sphere(ro_t, rd_t, 4.18);
    if (outer.x > outer.y || outer.y < 0.0) {
      return vec4f(0.0);
    }
    p = ro_t + rd_t * max(0.0, outer.x);
  }
  var v = rd_t;

  var accum = vec3f(0.0);
  var transmit = 1.0;
  var captured = false;
  var min_r = length(p);
  var min_v = v;
  var jet_accum = vec3f(0.0);

  // Curved-ray Schwarzschild geodesic integration: deflects null rays around mass -> creates
  // upper/lower warped lensed images of the back of the accretion disc + Einstein photon ring.
  for (var step = 0; step < 56; step = step + 1) {
    let r = length(p);
    if (r < r_s) {
      captured = true;
      break;
    }
    if (r > 4.35 && dot(p, v) > 0.0) {
      break;
    }
    if (r < min_r) {
      min_r = r;
      min_v = v;
    }

    let ds = clamp(r * 0.082, 0.014, 0.26);
    let h = cross(p, v);
    let h2 = dot(h, h);
    let accel = -1.5 * r_s * h2 / pow(max(r, 0.1), 5.0);
    let next_v = normalize(v + p * (accel * ds));
    let next_p = p + (v + next_v) * (0.5 * ds);

    // Crossed equatorial plane y = 0 -> primary front disc OR gravitationally lensed rear arch!
    if ((p.y * next_p.y <= 0.0) && (abs(next_p.y - p.y) > 1e-6)) {
      let t_cross = abs(p.y) / (abs(p.y) + abs(next_p.y));
      let hit_p = mix(p, next_p, t_cross);
      let d_sample = sample_accretion_crossing(
        hit_p, next_v, r_s, r_in, disk_r, subkind, spin, accretion_opacity, time, salt,
      );
      if (d_sample.a > 0.001) {
        accum = accum + transmit * d_sample.rgb * d_sample.a;
        transmit = transmit * (1.0 - d_sample.a);
        if (transmit < 0.015) {
          break;
        }
      }
    }

    // Relativistic collimated polar jets along local ±Y
    if (jet_strength > 0.02 && abs(p.y) > 0.24 && abs(p.y) < 3.4) {
      let jet_axis = abs(p.y);
      let cone_w = 0.045 + jet_axis * 0.065;
      let j_rho = length(p.xz);
      if (j_rho < cone_w * 3.5) {
        let env = exp(-(j_rho * j_rho) / (cone_w * cone_w)) * smoothstep(0.24, 0.55, jet_axis) * exp(-jet_axis * 0.68);
        let j_lut = sample_lut(vec3f(p.xz * 2.4, p.y * 0.7 - sign(p.y) * time * 1.4), salt + 41.2);
        let hel = 0.45 + 0.85 * j_lut.b;
        let j_col = mix(phenom.color_a.rgb, vec3f(0.45, 0.78, 1.0), 0.72) * env * hel * jet_strength * 1.65;
        jet_accum = jet_accum + transmit * j_col * ds;
      }
    }

    p = next_p;
    v = next_v;
  }

  // Relativistic photon ring (Einstein sphere grazing `r_ph`) + soft gravitational lensing halo
  if (!captured) {
    let photon_ring = exp(-pow((min_r - r_ph) / 0.028, 2.0)) * 1.65;
    let secondary_halo = exp(-max(0.0, min_r - r_ph) * 4.8) * 0.24;
    let ring_col = mix(phenom.color_a.rgb, vec3f(1.0, 0.96, 0.90), 0.45);
    accum = accum + transmit * (ring_col * photon_ring + mix(phenom.color_a.rgb, phenom.color_b.rgb, 0.4) * secondary_halo) * clamp(accretion_opacity, 0.2, 1.5);
  }
  accum = accum + jet_accum;

  let final_rgb = tonemap_phenom(accum);
  if (captured) {
    // Event horizon silhouette occludes background stars behind it while preserving front plasma
    return vec4f(final_rgb, 1.0);
  }
  let alpha = clamp(max(1.0 - transmit, clamp(length(final_rgb) * 1.15, 0.0, 1.0)), 0.0, 1.0);
  return vec4f(final_rgb, alpha);
}

fn render_supernova(ro: vec3f, rd: vec3f, frag_xy: vec2f, opacity: f32) -> vec4f {
  let hit = intersect_sphere(ro, rd, 1.65);
  if (hit.y < 0.0 || hit.x > hit.y) {
    return vec4f(0.0);
  }
  let t_start = max(0.0, hit.x);
  let t_end = hit.y;
  let cam_dist = length(ro);
  let steps = select(32, 16, cam_dist > 5.0 || opacity < 0.25);
  let dt = (t_end - t_start) / f32(steps);
  let jitter = ign(frag_xy);
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let phase = clamp(phenom.params_a.z, 0.1, 0.95);
  let shell_r = 0.56 + phase * 0.62;
  let exterior_t = smoothstep(0.25, 2.35, cam_dist);
  let interior_density = mix(0.24, 1.0, exterior_t);

  var accum = vec3f(0.0);
  var transmit = 1.0;

  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let near_fade = smoothstep(0.08, 0.72, t);
    if (near_fade <= 0.002) {
      continue;
    }
    let p = ro + rd * t;
    let r = length(p);
    let shell_dist = abs(r - shell_r);
    let inner_shock = abs(r - shell_r * 0.62);
    let shell_env = exp(-(shell_dist * shell_dist) / 0.08) + exp(-(inner_shock * inner_shock) / 0.05) * 0.55;
    if (shell_env < 0.008) {
      continue;
    }

    let lut = sample_lut(p * 0.95 + vec3f(time * 0.025), salt);
    let lut_hi = sample_lut(p * 2.1 - vec3f(time * 0.015), salt + 19.4);
    let tendril = pow(smoothstep(0.24, 0.86, lut.b * 0.58 + lut_hi.b * 0.42), 1.65);
    let billow = smoothstep(0.42, 0.82, lut.g);
    let density = shell_env * (tendril * 0.92 + billow * 0.16) * interior_density * near_fade;

    if (density > 0.005) {
      let col = mix(phenom.color_a.rgb, phenom.color_b.rgb, clamp(r / 1.28, 0.0, 1.0));
      let a = 1.0 - exp(-density * dt * 1.45);
      accum = accum + transmit * col * a * (0.65 + 0.85 * tendril);
      transmit = transmit * exp(-density * dt * 0.95);
      if (transmit < 0.02) {
        break;
      }
    }
  }

  let t_core = max(0.0, -dot(ro, rd));
  let impact = length(ro + rd * t_core);
  let pulsar = exp(-impact * impact * 45.0) * 1.65 + exp(-impact * 6.0) * 0.45 * smoothstep(0.40, 1.8, cam_dist);
  accum = accum + phenom.color_a.rgb * pulsar * transmit;
  let alpha = min(clamp(1.0 - transmit + pulsar * 0.7, 0.0, 1.0), mix(0.65, 1.0, exterior_t));
  return vec4f(tonemap_phenom(accum), alpha);
}

fn render_rogue_star(ro: vec3f, rd: vec3f) -> vec4f {
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let lum = max(0.5, phenom.params_a.z);

  let hit = intersect_sphere(ro, rd, 0.38);
  let impact = length(ro - rd * dot(ro, rd));
  let corona = exp(-max(0.0, impact - 0.36) * 4.2) * 0.75 * lum;

  // 4-point optical diffraction spikes
  let right_dot = abs(dot(ro - rd * dot(ro, rd), phenom.camera_right_kind.xyz));
  let up_dot = abs(dot(ro - rd * dot(ro, rd), phenom.camera_up_subkind.xyz));
  let spike = (exp(-right_dot * 55.0) * exp(-up_dot * 2.2) + exp(-up_dot * 55.0) * exp(-right_dot * 2.2)) * 0.55;

  if (hit.x > 0.0 && hit.x <= hit.y) {
    let p = ro + rd * hit.x;
    let n = normalize(p);
    let mu = max(0.0, dot(n, -rd));
    let granules = 0.75 + 0.45 * fbm3(n * 5.5 + vec3f(time * 0.05), salt);
    let limb = mix(0.45, 1.2, pow(mu, 0.55));
    let surface = phenom.color_a.rgb * granules * limb * (0.9 + 0.2 * lum);
    return vec4f(surface + phenom.color_a.rgb * (corona * 0.35 + spike), 1.0);
  }

  let halo = phenom.color_a.rgb * (corona + spike);
  return vec4f(halo, clamp(corona + spike, 0.0, 1.0));
}

fn render_rogue_planet(ro: vec3f, rd: vec3f) -> vec4f {
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let ring_opacity = phenom.params_a.z;
  let ring_tilt = phenom.params_a.w;
  let axial_tilt = phenom.params_b.x;
  let thermal = phenom.params_b.y;

  let sphere_hit = intersect_sphere(ro, rd, 0.72);
  let has_planet = sphere_hit.x > 0.0 && sphere_hit.x <= sphere_hit.y;

  var ring_col = vec3f(0.0);
  var ring_alpha = 0.0;
  var ring_t = -1.0;
  if (ring_opacity > 0.05) {
    let ro_r = rotate_tilt_x(ro, ring_tilt);
    let rd_r = normalize(rotate_tilt_x(rd, ring_tilt));
    if (abs(rd_r.y) > 1e-4) {
      let tp = -ro_r.y / rd_r.y;
      if (tp > 0.0) {
        let rp = ro_r + rd_r * tp;
        let rad = length(rp.xz);
        if (rad > 0.96 && rad < 1.52) {
          let band = 0.55 + 0.45 * sin(rad * 46.0 + fbm(rp.xz * 6.0, salt) * 2.5);
          let env = smoothstep(0.96, 1.06, rad) * smoothstep(1.52, 1.38, rad);
          let shadow = smoothstep(0.55, 0.95, length(rp.xz - normalize(vec2f(0.6, 0.5)) * min(0.0, dot(rp.xz, normalize(vec2f(0.6, 0.5))))));
          ring_col = mix(phenom.color_a.rgb, phenom.color_b.rgb, band) * (0.45 + 0.55 * shadow);
          ring_alpha = env * ring_opacity * (0.45 + 0.55 * band);
          ring_t = tp;
        }
      }
    }
  }

  var planet_col = vec3f(0.0);
  var planet_alpha = 0.0;
  if (has_planet) {
    let p = ro + rd * sphere_hit.x;
    let n = normalize(p);
    let n_rot = rotate_tilt_x(n, axial_tilt);
    let spin_lon = atan2(n_rot.z, n_rot.x) + time * 0.04;
    let q = vec3f(cos(spin_lon) * length(n_rot.xz), n_rot.y, sin(spin_lon) * length(n_rot.xz));
    let bands = 0.5 + 0.5 * sin(n_rot.y * 14.0 + fbm3(q * 3.8, salt) * 3.5);
    let albedo = mix(phenom.color_a.rgb, phenom.color_b.rgb, bands);

    // Dim interstellar starlight + cool rim scattering + subtle deep-crust geothermal rifts.
    let starlight_dir = normalize(vec3f(0.55, 0.42, 0.72));
    let ndotl = max(0.0, dot(n, starlight_dir));
    let ambient = 0.14;
    let mu = max(0.0, dot(n, -rd));
    let fresnel = pow(1.0 - mu, 3.2);
    let rift = smoothstep(0.66, 0.84, fbm3(q * 6.2, salt + 13.7)) * thermal * (1.0 - ndotl * 0.6);

    planet_col = albedo * (ambient + ndotl * 0.72) + mix(phenom.color_b.rgb, vec3f(0.55, 0.72, 1.0), 0.5) * fresnel * 0.28 + phenom.color_c.rgb * rift * 0.85;
    planet_alpha = 1.0;
  }

  if (ring_alpha > 0.0 && (!has_planet || (ring_t > 0.0 && ring_t < sphere_hit.x))) {
    let behind = planet_col * planet_alpha * (1.0 - ring_alpha);
    return vec4f(ring_col * ring_alpha + behind, max(ring_alpha, planet_alpha));
  }
  if (has_planet) {
    return vec4f(planet_col, 1.0);
  }
  return vec4f(ring_col * ring_alpha, ring_alpha);
}

fn render_megastructure(ro: vec3f, rd: vec3f) -> vec4f {
  let subkind = i32(round(phenom.camera_up_subkind.w));
  let time = phenom.params_a.x;
  let metal = phenom.color_a.rgb;
  let glow = phenom.color_b.rgb;

  // Host star for Dyson / Ringworld variants (0, 1, 2)
  let star_hit = intersect_sphere(ro, rd, 0.24);
  let impact = length(ro - rd * dot(ro, rd));
  let star_glow = exp(-max(0.0, impact - 0.22) * 5.2) * 0.55;

  if (subkind == 1) {
    // Dyson Sphere with cutaway revealing the central star
    let shell_hit = intersect_sphere(ro, rd, 0.88);
    var col = vec3f(0.0);
    if (shell_hit.x > 0.0 && shell_hit.x <= shell_hit.y) {
      let p = ro + rd * shell_hit.x;
      let cutaway = p.z > 0.32 && p.y > -0.25;
      if (!cutaway) {
        let n = normalize(p);
        let lat = abs(sin(n.y * 16.0));
        let lon = abs(sin(atan2(n.z, n.x) * 12.0));
        let seam = smoothstep(0.92, 0.99, max(lat, lon));
        let shade = 0.25 + 0.75 * max(0.0, dot(n, normalize(vec3f(0.4, 0.6, 0.7))));
        col = metal * shade + glow * seam * 1.15;
        return vec4f(col, 1.0);
      }
    }
    if (star_hit.x > 0.0 && star_hit.x <= star_hit.y) {
      return vec4f(phenom.color_c.rgb * 1.35, 1.0);
    }
    return vec4f(phenom.color_c.rgb * star_glow, clamp(star_glow, 0.0, 1.0));
  }

  if (subkind == 2) {
    // Niven Ringworld tilted around host star
    let ro_t = rotate_tilt_x(ro, 0.42);
    let rd_t = normalize(rotate_tilt_x(rd, 0.42));
    var ring_col = vec3f(0.0);
    var ring_alpha = 0.0;
    if (abs(rd_t.y) > 1e-4) {
      let tp = -ro_t.y / rd_t.y;
      if (tp > 0.0) {
        let p = ro_t + rd_t * tp;
        let r = length(p.xz);
        if (r > 0.88 && r < 1.12) {
          let theta = atan2(p.z, p.x) + time * 0.12;
          let segment = smoothstep(0.82, 0.98, abs(sin(theta * 12.0)));
          ring_col = mix(metal * 0.8, glow * 1.2, 0.55) + glow * segment * 0.4;
          ring_alpha = 0.98;
        }
      }
    }
    if (ring_alpha > 0.0 && (star_hit.x < 0.0 || (-ro_t.y / rd_t.y) < star_hit.x)) {
      return vec4f(ring_col, ring_alpha);
    }
    if (star_hit.x > 0.0 && star_hit.x <= star_hit.y) {
      return vec4f(phenom.color_c.rgb * 1.35, 1.0);
    }
    let total = ring_col + phenom.color_c.rgb * star_glow;
    return vec4f(total, max(ring_alpha, clamp(star_glow, 0.0, 1.0)));
  }

  if (subkind == 3) {
    // Wormhole / Warp Gate
    let ro_t = rotate_tilt_x(ro, 0.28);
    let rd_t = normalize(rotate_tilt_x(rd, 0.28));
    if (abs(rd_t.z) > 1e-4) {
      let tp = -ro_t.z / rd_t.z;
      if (tp > 0.0) {
        let p = ro_t + rd_t * tp;
        let r = length(p.xy);
        let ring = exp(-pow((r - 0.86) / 0.06, 2.0));
        let angle = atan2(p.y, p.x);
        let pylon = pow(abs(cos(angle * 2.0)), 18.0) * smoothstep(0.68, 0.85, r) * smoothstep(1.08, 0.9, r);
        let swirl = fbm(p.xy * 4.5 + vec2f(cos(angle - time * 0.6), sin(angle - time * 0.6)), phenom.params_a.y);
        let portal = smoothstep(0.82, 0.65, r) * (0.45 + 0.75 * swirl);
        let rgb = metal * (ring * 1.2 + pylon * 1.4) + glow * (ring * 0.8 + portal * 1.3);
        let alpha = clamp(ring + pylon + portal, 0.0, 1.0);
        return vec4f(rgb, alpha);
      }
    }
    return vec4f(0.0);
  }

  if (subkind == 4) {
    // Derelict Array: fractured orbital ring + pulsing beacons
    let ro_t = rotate_tilt_x(ro, 0.55);
    let rd_t = normalize(rotate_tilt_x(rd, 0.55));
    if (abs(rd_t.y) > 1e-4) {
      let tp = -ro_t.y / rd_t.y;
      if (tp > 0.0) {
        let p = ro_t + rd_t * tp;
        let r = length(p.xz);
        let angle = atan2(p.z, p.x);
        let arc_gap = smoothstep(0.15, 0.45, sin(angle * 3.0 + 0.7));
        let truss = exp(-pow((r - 0.78) / 0.08, 2.0)) * arc_gap;
        let beacon = pow(max(0.0, sin(angle * 6.0)), 24.0) * (0.5 + 0.5 * sin(time * 3.2)) * truss;
        let rgb = metal * truss * 0.9 + glow * beacon * 2.2;
        return vec4f(rgb, clamp(truss, 0.0, 1.0));
      }
    }
    return vec4f(0.0);
  }

  // Default subkind 0: Dyson Swarm (central star + orbital collector bands)
  var swarm = vec3f(0.0);
  var swarm_a = 0.0;
  for (var band = 0; band < 3; band = band + 1) {
    let tilt = 0.35 + f32(band) * 0.58;
    let ro_t = rotate_tilt_x(ro, tilt);
    let rd_t = normalize(rotate_tilt_x(rd, tilt));
    if (abs(rd_t.y) > 1e-4) {
      let tp = -ro_t.y / rd_t.y;
      if (tp > 0.0) {
        let p = ro_t + rd_t * tp;
        let r = length(p.xz);
        let shell_r = 0.55 + f32(band) * 0.22;
        let ring_hit = exp(-pow((r - shell_r) / 0.035, 2.0));
        let angle = atan2(p.z, p.x) + time * (0.18 - f32(band) * 0.05);
        let node = smoothstep(0.55, 0.92, sin(angle * 18.0)) * ring_hit;
        swarm = swarm + mix(metal, glow, 0.65) * node * 1.1;
        swarm_a = max(swarm_a, node * 0.9);
      }
    }
  }
  if (star_hit.x > 0.0 && star_hit.x <= star_hit.y) {
    return vec4f(phenom.color_c.rgb * 1.35 + swarm * 0.4, 1.0);
  }
  let total = phenom.color_c.rgb * star_glow + swarm;
  return vec4f(total, clamp(max(star_glow, swarm_a), 0.0, 1.0));
}

@fragment
fn fs_phenomenon(in: PhenomOut) -> @location(0) vec4f {
  let r = phenom.camera_pos_radius.w;
  let ro = phenom.camera_pos_radius.xyz / max(r, 1e-6);
  // `in.world_pos` is already relative to the camera, so it is the ray direction vector.
  let rd = normalize(in.world_pos);
  let kind = i32(round(phenom.camera_right_kind.w));
  let opacity = clamp(phenom.params_b.w, 0.0, 1.0);
  if (opacity <= 0.001) {
    return vec4f(0.0);
  }

  var out_col = vec4f(0.0);
  if (kind == 0) {
    out_col = render_nebula(ro, rd, in.position.xy, opacity);
  } else if (kind == 1) {
    out_col = render_black_hole(ro, rd);
  } else if (kind == 2) {
    out_col = render_supernova(ro, rd, in.position.xy, opacity);
  } else if (kind == 3) {
    out_col = render_rogue_star(ro, rd);
  } else if (kind == 5) {
    out_col = render_rogue_planet(ro, rd);
  } else {
    out_col = render_megastructure(ro, rd);
  }
  return out_col * opacity;
}
