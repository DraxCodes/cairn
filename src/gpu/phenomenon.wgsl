// Unified procedural 3D phenomenon shader for v2 non-galaxy scenes:
//   0 = nebula, 1 = black-hole, 2 = supernova, 3 = rogue-star, 4 = megastructure.
//
// Expects `noise.wgsl` (`fbm`, `fbm3`, `value_noise3`) to be prepended at compile time.
// Scale-invariant: the phenomenon sits at world origin `(0, 0, 0)` with characteristic radius `1.0`
// display units, and `camera_pos_radius.xyz` arrives in units of that radius.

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
  let uv = corners[vertex_index] * 2.4;
  let r = phenom.camera_pos_radius.w;
  // `view_proj` expects camera-relative coordinates (camera sits at origin of view space).
  let center_rel = -phenom.camera_pos_radius.xyz;
  let world_pos =
    center_rel +
    phenom.camera_right_kind.xyz * (uv.x * r) +
    phenom.camera_up_subkind.xyz * (uv.y * r);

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

fn render_nebula(ro: vec3f, rd: vec3f, frag_xy: vec2f, opacity: f32) -> vec4f {
  let hit = intersect_sphere(ro, rd, 1.55);
  if (hit.y < 0.0 || hit.x > hit.y) {
    return vec4f(0.0);
  }
  let t_start = max(0.0, hit.x);
  let t_end = hit.y;
  let cam_dist = length(ro);
  let steps = select(select(12, 9, cam_dist > 3.5), 6, cam_dist > 10.0 || opacity < 0.25);
  let dt = (t_end - t_start) / f32(steps);
  let jitter = ign(frag_xy);

  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let cavity = clamp(phenom.params_a.z, 0.05, 0.65);
  let gas_density = phenom.params_a.w;
  let dust_density = phenom.params_b.x;
  let noise_scale = max(1.0, phenom.params_b.y);
  let warp_strength = phenom.params_b.z;

  var accum = vec3f(0.0);
  var transmit = 1.0;

  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let p = ro + rd * t;
    let r = length(p);
    let radial = smoothstep(1.52, 0.35, r) * smoothstep(cavity * 0.45, cavity + 0.35, r);
    if (radial <= 0.002) {
      continue;
    }
    let wp = p * 1.4 + vec3f(salt, salt * 0.61, salt * 0.37);
    let warp_vec = vec3f(
      value_noise3(wp + vec3f(time * 0.015, 0.0, 0.0)),
      value_noise3(wp + vec3f(0.0, 3.1, 0.0) + vec3f(5.7)),
      value_noise3(wp + vec3f(0.0, 0.0, 7.3) + vec3f(11.3)),
    ) - vec3f(0.5);
    let q = p * noise_scale + warp_vec * warp_strength;
    let d_raw = fbm3(q, salt + 1.9);
    let density = max(0.0, d_raw - 0.24) * radial * gas_density * 1.8;

    if (density > 0.002) {
      let col_t = clamp((r - cavity) / max(0.25, 1.3 - cavity), 0.0, 1.0);
      let emit_col = select(
        mix(phenom.color_b.rgb, phenom.color_c.rgb, (col_t - 0.5) * 2.0),
        mix(phenom.color_a.rgb, phenom.color_b.rgb, col_t * 2.0),
        col_t < 0.5,
      );
      var dust = 0.0;
      if (dust_density > 0.01) {
        dust = clamp(fbm3_2(q * 1.9, salt + 21.0) * dust_density * 0.35, 0.0, 0.65);
      }
      let step_alpha = 1.0 - exp(-density * dt * 2.1);
      accum = accum + transmit * emit_col * step_alpha * (1.0 - dust * 0.5);
      transmit = transmit * exp(-(density + dust * density) * dt * 1.15);
      if (transmit < 0.02) {
        break;
      }
    }
  }

  let core_glow = exp(-dot(ro - rd * dot(ro, rd), ro - rd * dot(ro, rd)) * 5.0) * 0.45;
  accum = accum + phenom.color_a.rgb * core_glow * transmit;
  let alpha = clamp(1.0 - transmit + core_glow * 0.6, 0.0, 1.0);
  return vec4f(accum, alpha);
}

fn render_black_hole(ro: vec3f, rd: vec3f) -> vec4f {
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let accretion_opacity = phenom.params_a.w;
  let jet_strength = phenom.params_b.x;
  let inc = phenom.params_b.y;
  let disk_r = max(1.1, phenom.params_b.z * 0.28);

  let ro_t = rotate_tilt_x(ro, -inc);
  let rd_t = normalize(rotate_tilt_x(rd, -inc));

  let bh_hit = intersect_sphere(ro_t, rd_t, 0.30);
  let has_horizon = bh_hit.x > 0.0 && bh_hit.x <= bh_hit.y;

  // Impact parameter for gravitational lensing photon ring & halo
  let closest_p = ro_t - rd_t * dot(ro_t, rd_t);
  let impact = length(closest_p);
  let photon_ring = exp(-pow((impact - 0.335) / 0.032, 2.0)) * 1.45;
  let lensing_halo = exp(-max(0.0, impact - 0.30) * 4.5) * 0.35;

  // Accretion disc in local XZ plane (y = 0)
  var disk_col = vec3f(0.0);
  var disk_alpha = 0.0;
  if (abs(rd_t.y) > 1e-4) {
    let t_plane = -ro_t.y / rd_t.y;
    if (t_plane > 0.0 && (!has_horizon || t_plane < bh_hit.x)) {
      let p = ro_t + rd_t * t_plane;
      let r = length(p.xz);
      if (r > 0.36 && r < disk_r) {
        let theta = atan2(p.z, p.x);
        let swirl = theta + 3.2 / max(r, 0.38) - time * 0.55;
        let bands = 0.45 + 0.55 * sin(r * 22.0 - time * 1.4 + fbm(vec2f(cos(swirl), sin(swirl)) * 3.0, salt) * 4.0);
        let radial_env = smoothstep(0.36, 0.48, r) * smoothstep(disk_r, disk_r * 0.42, r);
        let tangent = normalize(vec3f(-p.z, 0.0, p.x));
        let doppler = 1.0 + 0.42 * dot(-rd_t, tangent);
        let radial_mix = clamp((r - 0.38) / max(0.2, disk_r - 0.38), 0.0, 1.0);
        let tint = mix(phenom.color_a.rgb, phenom.color_b.rgb, radial_mix);
        let intensity = radial_env * bands * doppler * accretion_opacity;
        disk_col = tint * intensity;
        disk_alpha = clamp(intensity * 0.9, 0.0, 0.96);
      }
    }
  }

  // Relativistic polar jets along local Y axis
  let jet_r = length(closest_p.xz);
  let jet_z = abs(closest_p.y);
  let jet = jet_strength * exp(-jet_r * jet_r * 160.0) * smoothstep(0.25, 0.55, jet_z) * exp(-jet_z * 1.1);
  let jet_col = mix(phenom.color_a.rgb, vec3f(0.55, 0.78, 1.0), 0.6) * jet;

  if (has_horizon) {
    // Horizon blocks background unless the front accretion disc lies in front of it
    let rgb = disk_col + jet_col * 0.45 + phenom.color_a.rgb * photon_ring * 0.4;
    return vec4f(rgb, 1.0);
  }

  let halo_col = mix(phenom.color_a.rgb, phenom.color_b.rgb, 0.35) * (photon_ring + lensing_halo);
  let total = disk_col + halo_col + jet_col;
  let alpha = clamp(max(disk_alpha, clamp(photon_ring + lensing_halo + jet, 0.0, 1.0)), 0.0, 1.0);
  return vec4f(total, alpha);
}

fn render_supernova(ro: vec3f, rd: vec3f, frag_xy: vec2f, opacity: f32) -> vec4f {
  let hit = intersect_sphere(ro, rd, 1.55);
  if (hit.y < 0.0 || hit.x > hit.y) {
    return vec4f(0.0);
  }
  let t_start = max(0.0, hit.x);
  let t_end = hit.y;
  let cam_dist = length(ro);
  let steps = select(18, 12, cam_dist > 5.0 || opacity < 0.25);
  let dt = (t_end - t_start) / f32(steps);
  let jitter = ign(frag_xy);
  let time = phenom.params_a.x;
  let salt = phenom.params_a.y;
  let phase = clamp(phenom.params_a.z, 0.1, 0.95);
  let shell_r = 0.55 + phase * 0.65;

  var accum = vec3f(0.0);
  var transmit = 1.0;

  for (var i = 0; i < steps; i = i + 1) {
    let t = t_start + (f32(i) + jitter) * dt;
    let p = ro + rd * t;
    let r = length(p);
    let shell_dist = abs(r - shell_r);
    let shell_env = exp(-(shell_dist * shell_dist) / 0.09);
    if (shell_env < 0.008) {
      continue;
    }
    let fil = fbm3(p * 3.2 + vec3f(time * 0.03), salt);
    let density = shell_env * smoothstep(0.26, 0.76, fil) * 1.65;
    if (density > 0.005) {
      let col = mix(phenom.color_a.rgb, phenom.color_b.rgb, clamp(r / 1.3, 0.0, 1.0));
      let a = 1.0 - exp(-density * dt * 2.2);
      accum = accum + transmit * col * a;
      transmit = transmit * exp(-density * dt * 1.2);
      if (transmit < 0.02) {
        break;
      }
    }
  }

  let impact = length(ro - rd * dot(ro, rd));
  let pulsar = exp(-impact * impact * 45.0) * 1.6 + exp(-impact * 6.0) * 0.45;
  accum = accum + phenom.color_a.rgb * pulsar * transmit;
  let alpha = clamp(1.0 - transmit + pulsar * 0.7, 0.0, 1.0);
  return vec4f(accum, alpha);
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
    var alpha = 0.0;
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
