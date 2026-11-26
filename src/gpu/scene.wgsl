// The star system: lit planets/moons/dwarfs, shadowed planetary rings, emissive star billboard,
// 3D Keplerian orbit lines, GPU-instanced minor-body belts/Trojans, and comet tails.
//
// Coordinates arrive **camera-relative** in display units (1 unit = the outermost major planet orbit).
// The CPU has already subtracted the camera in double precision (ADR-0008).
// Depth is reverse-Z: 1 at the near plane, 0 at infinity, compared with `greater`.

struct Scene {
  view_proj: mat4x4f,
  // xyz: camera-relative star centre; w: the star's drawn radius (the glare quad).
  star_center: vec4f,
  // rgb: the star's linear colour; w: the radius of the opaque core.
  star_color: vec4f,
  // The billboard basis, so the star quad and belt particles always face the camera.
  camera_right: vec4f,
  camera_up: vec4f,
  // x: seconds, y: body count, z: near plane, w: aspect.
  frame_meta: vec4f,
  // x: shared crossfade `lod`, y: focal pixels, z: star minimum px, w: reserved.
  lod_meta: vec4f,
};

@group(0) @binding(0) var<uniform> scene: Scene;

struct PlanetOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec3f,
  @location(1) atmosphere: f32,
  @location(2) surface: vec3f,
  // x: per-body seed, y: surface class (0..6), z: detail 0..1.
  @location(3) extras: vec3f,
  @location(4) light: vec3f,
  @location(5) view: vec3f,
  @location(6) fade: f32,
  // x: ringInnerRatio, y: ringOuterRatio, z: ringOpacity, w: ringStyle
  @location(7) ring_info: vec4f,
};

// Inverse of the surface rotation (spin about y, then tilt about x).
fn to_local(v: vec3f, spin: f32, tilt: f32) -> vec3f {
  let ct = cos(-tilt);
  let st = sin(-tilt);
  let untilted = vec3f(v.x, ct * v.y - st * v.z, st * v.y + ct * v.z);
  let cs = cos(-spin);
  let ss = sin(-spin);
  return vec3f(cs * untilted.x + ss * untilted.z, untilted.y, -ss * untilted.x + cs * untilted.z);
}

@vertex
fn vs_planet(
  @location(0) local: vec3f,
  @location(1) local_normal: vec3f,
  @location(2) center_radius: vec4f,
  @location(3) color_atmosphere: vec4f,
  // Per-instance: tilt (x), spin (y), seed (z), class (w).
  @location(4) tilt_spin: vec4f,
  // Per-instance: detail (x), ringInnerRatio (y), ringOuterRatio (z), ringOpacity (w).
  @location(5) extra: vec4f,
) -> PlanetOut {
  var displaced = local;
  if (i32(tilt_spin.w + 0.5) == 7) {
    let seed_v = vec3f(tilt_spin.z * 7.3, tilt_spin.z * 13.1, tilt_spin.z * 19.7);
    let lump1 = sin(local.x * 3.1 + seed_v.x) * cos(local.y * 2.7 + seed_v.y) * sin(local.z * 3.4 + seed_v.z);
    let lump2 = sin(local.x * 6.3 - seed_v.z) * cos(local.z * 5.8 + seed_v.x);
    let squash = vec3f(1.22, 0.78, 0.94);
    displaced = local * squash * (1.0 + 0.24 * lump1 + 0.10 * lump2);
  }

  let spin = tilt_spin.y;
  let c = cos(spin);
  let s = sin(spin);
  let spun = vec3f(c * displaced.x + s * displaced.z, displaced.y, -s * displaced.x + c * displaced.z);

  let tilt = tilt_spin.x;
  let ct = cos(tilt);
  let st = sin(tilt);
  let tilted = vec3f(spun.x, ct * spun.y - st * spun.z, st * spun.y + ct * spun.z);

  let world = tilted * center_radius.w + center_radius.xyz;

  var out: PlanetOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.color = color_atmosphere.rgb;
  out.atmosphere = color_atmosphere.w;
  out.surface = local;
  out.extras = vec3f(tilt_spin.z, tilt_spin.w, extra.x);
  out.light = to_local(normalize(scene.star_center.xyz - world), spin, tilt);
  out.view = to_local(normalize(-world), spin, tilt);
  out.fade = 1.0 - smoothstep(0.15, 0.65, scene.lod_meta.x);
  out.ring_info = vec4f(extra.y, extra.z, abs(extra.w), select(0.0, 1.0, extra.w >= 0.0));
  return out;
}

// --- ring density shared by rings & planet ring-shadows -----------------------------------

fn saturn_ring_density(u: f32) -> f32 {
  if (u <= 0.0 || u >= 1.0) {
    return 0.0;
  }
  // C ring (0.0..0.22), B ring (0.22..0.60), Cassini division (0.60..0.67),
  // A ring (0.67..0.96) with Encke gap (0.87..0.895), thin F ring (0.98).
  let fine = 0.86 + 0.14 * sin(u * 145.0) * cos(u * 47.0);
  if (u < 0.22) {
    return smoothstep(0.0, 0.08, u) * (0.26 + 0.14 * sin(u * 80.0));
  }
  if (u < 0.60) {
    let b_edge = smoothstep(0.20, 0.24, u) * (1.0 - smoothstep(0.58, 0.605, u));
    return (0.76 + 0.24 * fine) * b_edge;
  }
  if (u < 0.67) {
    // Cassini Division
    return 0.07;
  }
  if (u < 0.96) {
    let encke = 1.0 - smoothstep(0.0, 0.014, abs(u - 0.882)) * 0.86;
    let a_edge = smoothstep(0.665, 0.685, u) * (1.0 - smoothstep(0.94, 0.965, u));
    return (0.58 + 0.20 * fine) * encke * a_edge;
  }
  // F ring
  return exp(-pow((u - 0.985) / 0.008, 2.0)) * 0.50;
}

fn outer_giant_ring_density(u: f32, seed: f32) -> f32 {
  if (u <= 0.0 || u >= 1.0) {
    return 0.0;
  }
  let r1 = exp(-pow((u - (0.25 + 0.08 * seed)) / 0.07, 2.0));
  let r2 = exp(-pow((u - (0.58 - 0.06 * seed)) / 0.055, 2.0));
  let r3 = exp(-pow((u - 0.86) / 0.045, 2.0));
  return clamp(r1 * 0.55 + r2 * 0.85 + r3 * 0.70, 0.0, 1.0);
}

// --- surface classes ---------------------------------------------------------------------

fn surface_scale(surfaceClass: i32) -> f32 {
  if (surfaceClass == 4) {
    return 2.6; // ocean continents
  }
  if (surfaceClass == 2) {
    return 3.2; // ice worlds
  }
  if (surfaceClass == 5) {
    return 4.1; // volcanic Io
  }
  if (surfaceClass == 6) {
    return 2.2; // hazy Titan
  }
  return 3.8; // rock / super-earth
}

fn world_height(dir: vec3f, seed: f32, scale: f32) -> f32 {
  return fbm3(dir * scale, seed * 5.7);
}

fn storm_shape(dir: vec3f, center: vec3f) -> vec4f {
  let angle = acos(clamp(dot(dir, center), -1.0, 1.0));
  let reference = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(center.y) > 0.9);
  let t1 = normalize(cross(center, reference));
  let t2 = cross(center, t1);
  let azimuth = atan2(dot(dir, t2), dot(dir, t1));
  let ragged = (fbm3(dir * 11.0, 5.9) - 0.5) * 7.0;
  let spiral = 0.5 + 0.5 * sin(azimuth * 2.0 - angle * 42.0 + ragged);
  let collar = smoothstep(0.52, 0.22, angle);
  let core = smoothstep(0.31, 0.09, angle) * (0.30 + 0.70 * spiral);
  let eye = smoothstep(0.085, 0.012, angle);
  return vec4f(collar, core, eye, angle);
}

fn gas_albedo(dir: vec3f, base: vec3f, seed: f32, timeSeconds: f32) -> vec3f {
  let latitude = dir.y;
  let drift = vec3f(0.0, timeSeconds * 0.0015, 0.0);
  let warp = fbm3(dir * 2.2 + drift, seed * 3.1) - 0.5;
  let bands = sin(latitude * 15.0 + warp * 2.2);
  let streaks = fbm3(dir * vec3f(5.0, 22.0, 5.0) + drift, seed * 8.3) - 0.5;

  let value = clamp(0.5 + 0.5 * bands + streaks * 0.34, 0.0, 1.0);
  var color = mix(base * 0.60, base * 1.20, smoothstep(0.24, 0.76, value));

  let poles = smoothstep(0.74, 1.0, abs(latitude));
  color = mix(color, base * 0.62, poles * 0.6);

  let stormDir = normalize(vec3f(
    hash31(vec3f(seed, 1.7, 3.1)) - 0.5,
    (hash31(vec3f(seed, 9.2, 5.5)) - 0.5) * 0.7,
    hash31(vec3f(seed, 4.4, 7.9)) - 0.5,
  ));
  let stormA = storm_shape(dir, stormDir);
  color = mix(color, base * 1.30, stormA.x * 0.55);
  color = mix(color, vec3f(base.r * 0.80 + 0.05, base.g * 0.46, base.b * 0.40), stormA.y * 0.85);
  color = mix(color, base * 0.38, stormA.z * 0.70);

  let stormDirB = vec3f(
    -0.866 * stormDir.x + 0.5 * stormDir.z,
    stormDir.y,
    -0.5 * stormDir.x - 0.866 * stormDir.z,
  );
  let stormB = storm_shape(dir, stormDirB);
  color = mix(color, base * 1.26, stormB.x * 0.5);
  color = mix(color, vec3f(base.r * 0.84 + 0.04, base.g * 0.52, base.b * 0.46), stormB.y * 0.80);
  color = mix(color, base * 0.40, stormB.z * 0.65);

  return color;
}

fn solid_albedo(dir: vec3f, base: vec3f, seed: f32, surfaceClass: i32, height: f32) -> vec3f {
  if (surfaceClass == 4) {
    let land = smoothstep(0.500, 0.532, height);
    let wander = fbm3(dir * 4.4, seed * 9.1) - 0.5;
    let shelf = smoothstep(0.410 + wander * 0.030, 0.500 + wander * 0.020, height);
    let deep = vec3f(0.017, 0.058, 0.16);
    let shallow = mix(
      vec3f(0.042, 0.19, 0.29),
      vec3f(0.026, 0.10, 0.19),
      smoothstep(0.30, 0.72, fbm3(dir * 2.6, seed * 4.2)),
    );
    let sea = mix(deep, shallow, shelf);
    let vegetation = mix(
      vec3f(0.13, 0.25, 0.10),
      vec3f(0.36, 0.31, 0.16),
      fbm3(dir * 5.5, seed * 6.1),
    );
    var color = mix(sea, vegetation, land);

    let capNoise = fbm3(dir * 5.2, seed * 7.9);
    let capEdge = 0.84 + 0.16 * (capNoise - 0.5);
    let cap = smoothstep(capEdge, capEdge + 0.085, abs(dir.y));
    let cracks = fbm3(dir * 14.0, seed * 3.3);
    let ice = mix(
      vec3f(0.62, 0.72, 0.85),
      vec3f(0.82, 0.88, 0.95),
      smoothstep(0.30, 0.72, cracks),
    );
    return mix(color, ice, cap);
  }

  if (surfaceClass == 2) {
    let lines = abs(fbm3(dir * 7.0, seed * 13.7) - 0.5);
    var color = mix(base * 0.70, vec3f(0.93, 0.96, 1.0), 0.22 + 0.75 * height);
    color = mix(color, vec3f(0.38, 0.48, 0.66), smoothstep(0.05, 0.0, lines) * 0.8);
    return color;
  }

  if (surfaceClass == 5) {
    // Volcanic (Io): sulfur-yellow & ochre mottled plains with dark basaltic paterae.
    let sulfur = mix(vec3f(0.66, 0.58, 0.18), vec3f(0.82, 0.76, 0.42), smoothstep(0.32, 0.72, height));
    let rust = vec3f(0.55, 0.28, 0.10);
    let mottling = fbm3(dir * 9.5, seed * 11.3);
    var color = mix(sulfur, rust, smoothstep(0.56, 0.78, mottling) * 0.7);
    let caldera = smoothstep(0.74, 0.86, fbm3(dir * 14.0, seed * 4.9));
    color = mix(color, vec3f(0.08, 0.06, 0.05), caldera * 0.85);
    return color;
  }

  if (surfaceClass == 6) {
    // Haze world (Titan): photochemical orange-amber clouds with subtle latitude banding.
    let band = sin(dir.y * 8.0 + (height - 0.5) * 3.2) * 0.5 + 0.5;
    var color = mix(vec3f(0.58, 0.39, 0.16), vec3f(0.78, 0.56, 0.28), band * 0.6 + height * 0.4);
    let polar_hood = smoothstep(0.72, 0.96, abs(dir.y));
    color = mix(color, vec3f(0.34, 0.36, 0.42), polar_hood * 0.45);
    return color;
  }

  if (surfaceClass == 7) {
    // Tumbling asteroid regolith: darker carbonaceous/silicate rock with sharp cratered contrast.
    let grit = fbm3(dir * 13.5, seed * 12.9);
    var color = base * (0.42 + 0.85 * height + 0.24 * (grit - 0.5));
    let crater = smoothstep(0.58, 0.80, grit) * smoothstep(0.36, 0.62, height);
    color = mix(color, color * 0.45, crater * 0.65);
    return color;
  }

  // Rock and super-earth.
  let grit = fbm3(dir * 11.0, seed * 12.9);
  var color = base * (0.52 + 0.72 * height + 0.16 * (grit - 0.5));
  let maria = smoothstep(0.46, 0.70, height);
  color = mix(color, base * 0.55, maria * 0.38);
  let crater = smoothstep(0.62, 0.82, grit) * smoothstep(0.40, 0.60, height);
  color = color + vec3f(0.05, 0.048, 0.046) * crater;
  return color;
}

fn ocean_clouds(dir: vec3f, seed: f32, timeSeconds: f32) -> f32 {
  let high = fbm3(dir * 4.4 + vec3f(timeSeconds * 0.05, 0.0, timeSeconds * 0.012), seed * 9.4);
  let low = fbm3(dir * 8.5 + vec3f(timeSeconds * 0.085, timeSeconds * 0.02, 0.0), seed * 3.7);
  return smoothstep(0.55, 0.74, high) * 0.62 + smoothstep(0.58, 0.78, low) * 0.38;
}

@fragment
fn fs_planet(in: PlanetOut) -> @location(0) vec4f {
  if (in.fade <= 0.01) {
    discard;
  }
  let dir = normalize(in.surface);
  let light = normalize(in.light);
  let view = normalize(in.view);
  let seed = in.extras.x;
  let surfaceClass = i32(in.extras.y + 0.5);
  let detail = clamp(in.extras.z, 0.0, 1.0);
  let timeSeconds = scene.frame_meta.x;

  var albedo = in.color;
  var height = 0.0;
  var relief = 0.0;

  if (surfaceClass == 3) {
    albedo = gas_albedo(dir, in.color, seed, timeSeconds);
  } else {
    let scale = surface_scale(surfaceClass);
    height = world_height(dir, seed, scale);
    albedo = solid_albedo(dir, in.color, seed, surfaceClass, height);
    relief = detail;
  }

  var bumpStrength = relief * 0.15;
  if (surfaceClass == 4) {
    bumpStrength = relief * 1.15 * smoothstep(0.48, 0.56, height) * (1.0 - smoothstep(0.70, 0.84, abs(dir.y)));
  }

  var normal = dir;
  if (bumpStrength > 0.02) {
    let pole = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(dir.y) > 0.95);
    let tangent = normalize(cross(pole, dir));
    let bitangent = cross(dir, tangent);
    let e = 0.022;
    let h1 = world_height(normalize(dir + tangent * e), seed, surface_scale(surfaceClass));
    let h2 = world_height(normalize(dir + bitangent * e), seed, surface_scale(surfaceClass));
    let slope = vec2f((h1 - height) / e, (h2 - height) / e);
    normal = normalize(dir - tangent * slope.x * bumpStrength - bitangent * slope.y * bumpStrength);
  }

  let smallWorld = 1.0 - clamp(detail, 0.0, 1.0);
  let wrap = 0.14 + 1.25 * smallWorld * smallWorld;
  let ndl = dot(normal, light);
  var diffuse = pow(clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0), 0.9);

  // Ring-casts-shadow-on-planet in the local equatorial plane (`y = 0`).
  if (in.ring_info.z > 0.01 && abs(light.y) > 1e-4) {
    let t_plane = -dir.y / light.y;
    if (t_plane > 0.0) {
      let hit = dir + light * t_plane;
      let r_ratio = length(hit.xz);
      if (r_ratio > in.ring_info.x && r_ratio < in.ring_info.y) {
        let u = (r_ratio - in.ring_info.x) / max(in.ring_info.y - in.ring_info.x, 1e-4);
        let density = select(
          outer_giant_ring_density(u, seed),
          saturn_ring_density(u),
          in.ring_info.w >= 0.5,
        );
        diffuse = diffuse * (1.0 - density * in.ring_info.z * 0.82);
      }
    }
  }

  let ambient = select(0.030, 0.062, surfaceClass == 3) + 0.08 * smallWorld * smallWorld;
  var color = albedo * (ambient + diffuse * 1.85);

  // Subtle glowing volcanic lava vents on volcanic moons (Io) near/past terminator.
  if (surfaceClass == 5) {
    let vents = smoothstep(0.79, 0.89, fbm3(dir * 14.0, seed * 4.9));
    color = color + vec3f(1.2, 0.36, 0.04) * vents * (0.35 + 0.65 * detail);
  }

  let limb = pow(clamp(dot(normal, view), 0.0, 1.0), 0.45);
  color = color * mix(0.68, 1.0, limb);

  if (surfaceClass == 4) {
    let seaMask = (1.0 - smoothstep(0.480, 0.520, height)) * smoothstep(0.0, 0.2, detail);
    let reflected = reflect(-light, normal);
    let glint = pow(max(dot(reflected, view), 0.0), 26.0);
    color = color + vec3f(1.0, 0.97, 0.88) * glint * seaMask * 1.1;
  }

  if (surfaceClass == 4) {
    let cloud = ocean_clouds(dir, seed, timeSeconds) * in.atmosphere;
    let cloudLight = ambient + diffuse * 1.1;
    color = mix(color, vec3f(0.95, 0.96, 1.0) * cloudLight, cloud * 0.6);
  }

  let fresnel = pow(1.0 - max(dot(normal, view), 0.0), 2.4);
  let baseTint = select(vec3f(0.34, 0.56, 0.94), vec3f(0.88, 0.62, 0.28), surfaceClass == 6);
  let rimTint = mix(baseTint, albedo * 2.0, 0.22);
  let rimPulse = 0.85 + 0.15 * fbm3(dir * 3.0 + vec3f(timeSeconds * 0.02, 0.0, 0.0), seed * 2.1);
  let rim = in.atmosphere * fresnel * (0.14 + 0.92 * diffuse) * rimPulse;
  color = color + rimTint * rim;

  let sunset = smoothstep(0.34, 0.0, abs(ndl - 0.10)) * in.atmosphere;
  color = color + vec3f(0.55, 0.22, 0.06) * sunset * 0.55;

  color = color / (vec3f(0.85) + color * 0.55);
  return vec4f(color, in.fade);
}

// --- Planetary Rings (Saturn & outer giants) ---------------------------------------------

struct RingOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec3f,
  @location(2) opacity: f32,
  // x: innerNorm, y: planetRadius, z: style, w: seed
  @location(3) ring_info: vec4f,
  @location(4) world_pos: vec3f,
  @location(5) planet_center: vec3f,
  @location(6) fade: f32,
};

@vertex
fn vs_ring(
  @builtin(vertex_index) index: u32,
  @location(0) center_outer: vec4f,
  @location(1) color_opacity: vec4f,
  // x: tiltRad, y: innerNorm, z: planetRadius, w: style
  @location(2) ring_meta: vec4f,
  @location(3) ring_extra: vec4f,
) -> RingOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];
  let outer = center_outer.w;
  let local_eq = vec3f(corner.x * outer, 0.0, corner.y * outer);

  let tilt = ring_meta.x;
  let ct = cos(tilt);
  let st = sin(tilt);
  let tilted = vec3f(local_eq.x, ct * local_eq.y - st * local_eq.z, st * local_eq.y + ct * local_eq.z);
  let world = center_outer.xyz + tilted;

  var out: RingOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.uv = corner;
  out.color = color_opacity.rgb;
  out.opacity = color_opacity.w;
  out.ring_info = vec4f(ring_meta.y, ring_meta.z, ring_meta.w, ring_extra.x);
  out.world_pos = world;
  out.planet_center = center_outer.xyz;
  out.fade = 1.0 - smoothstep(0.15, 0.65, scene.lod_meta.x);
  return out;
}

@fragment
fn fs_ring(in: RingOut) -> @location(0) vec4f {
  if (in.fade <= 0.01) {
    discard;
  }
  let r_norm = length(in.uv);
  let inner = in.ring_info.x;
  if (r_norm > 1.0 || r_norm < inner) {
    discard;
  }

  let u = (r_norm - inner) / max(1.0 - inner, 1e-4);
  let style = in.ring_info.z;
  let seed = in.ring_info.w;
  let density = select(outer_giant_ring_density(u, seed), saturn_ring_density(u), style >= 0.5);
  let alpha = density * in.opacity * in.fade;
  if (alpha <= 0.004) {
    discard;
  }

  // Analytical planet-casts-shadow-on-ring.
  let to_sun = normalize(scene.star_center.xyz - in.world_pos);
  let oc = in.world_pos - in.planet_center;
  let b = dot(oc, to_sun);
  var sun_shadow = 1.0;
  if (b < 0.0) {
    let c2 = max(0.0, dot(oc, oc) - b * b);
    let r_planet = in.ring_info.y;
    sun_shadow = smoothstep(r_planet * 0.96, r_planet * 1.06, sqrt(c2));
  }

  // Subtle colour temperature bands across Saturn's rings.
  let band_tint = mix(vec3f(0.86, 0.84, 0.80), vec3f(1.06, 0.98, 0.88), smoothstep(0.2, 0.6, u));
  let to_eye = normalize(-in.world_pos);
  let scatter = 0.82 + 0.28 * pow(max(0.0, dot(-to_sun, to_eye)), 2.0);
  let lit = (0.06 + 0.94 * sun_shadow * scatter) * in.color * band_tint;
  return vec4f(lit, alpha);
}

// --- Star Billboard & Core ---------------------------------------------------------------

struct StarOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

fn star_surface(r: f32) -> f32 {
  return pow(max(0.0, 1.0 - r * r), 0.42) * smoothstep(1.0, 0.90, r);
}

fn star_glow(uv: vec2f) -> f32 {
  let d = length(uv);
  let theta = atan2(uv.y, uv.x);
  let structure = 0.86 + 0.14 * fbm3(vec3f(cos(theta), sin(theta), 0.5) * 2.4, 3.7);
  let corona = pow(max(0.0, 1.0 - d), 3.4) * 0.62 * structure;
  let halo = pow(max(0.0, 1.0 - d), 1.35) * 0.07;
  let streak = exp(-abs(uv.y) * 18.0) * pow(max(0.0, 1.0 - d), 2.2) * 0.05;
  return corona + halo + streak;
}

fn star_shade(raw: f32, surface: f32) -> vec4f {
  let mapped = raw / (0.70 + 0.60 * raw);
  let tint = mix(scene.star_color.rgb, vec3f(1.0, 0.98, 0.95), 0.55 * surface);
  return vec4f(tint * mapped, 1.0);
}

fn star_quad(corner: vec2f, radius: f32) -> vec4f {
  let world = scene.star_center.xyz
    + scene.camera_right.xyz * corner.x * radius
    + scene.camera_up.xyz * corner.y * radius;
  return scene.view_proj * vec4f(world, 1.0);
}

@vertex
fn vs_star(@builtin(vertex_index) index: u32) -> StarOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];

  var out: StarOut;
  out.position = star_quad(corner, scene.star_center.w);
  out.uv = corner;
  return out;
}

@vertex
fn vs_star_core(@builtin(vertex_index) index: u32) -> StarOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];

  var out: StarOut;
  out.position = star_quad(corner, scene.star_color.w);
  out.uv = corner;
  return out;
}

@fragment
fn fs_star_core(in: StarOut) -> @location(0) vec4f {
  let r = length(in.uv);
  let fade = 1.0 - smoothstep(0.45, 0.75, scene.lod_meta.x);
  if (r > 1.0 || fade <= 0.01) {
    discard;
  }
  let ratio = scene.star_color.w / scene.star_center.w;
  let surface = star_surface(r);
  let shade = star_shade(surface + star_glow(in.uv * ratio), surface);
  return vec4f(shade.rgb, fade);
}

@fragment
fn fs_star(in: StarOut) -> @location(0) vec4f {
  let d = length(in.uv);
  if (d < scene.star_color.w / scene.star_center.w) {
    discard;
  }
  let handoff = smoothstep(0.45, 0.85, scene.lod_meta.x);
  let shade = star_shade(star_glow(in.uv), 0.0);
  let identity = vec3f(0.82, 0.93, 1.0);
  let tinted = mix(shade.rgb, identity * (shade.r + shade.g + shade.b) / 3.0, 0.72 * handoff);
  return vec4f(tinted * mix(1.0, 3.4, handoff), 1.0);
}

// --- 3D Keplerian Orbit Lines & Moon Orbits ----------------------------------------------

struct OrbitOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
};

@vertex
fn vs_orbit(
  @location(0) pos_radius: vec4f,
  @location(1) color_alpha: vec4f,
) -> OrbitOut {
  let is_moon = pos_radius.w < 0.0;
  let world = select(scene.star_center.xyz + pos_radius.xyz, pos_radius.xyz, is_moon);
  let eye = length(scene.star_center.xyz);
  let radius = abs(pos_radius.w);

  var out: OrbitOut;
  out.position = scene.view_proj * vec4f(world, 1.0);

  var opacity = 1.0;
  if (is_moon) {
    let dist_to_vertex = length(world);
    opacity = smoothstep(radius * 0.10, radius * 0.45, dist_to_vertex);
  } else {
    let outside = smoothstep(radius * 1.04, radius * 1.55, eye);
    let inSystem = smoothstep(0.65, 1.02, eye);
    let nearClip = smoothstep(0.18, 0.65, length(world));

    var sunFade = 1.0;
    let starClip = scene.view_proj * vec4f(scene.star_center.xyz, 1.0);
    let edgeClip = scene.view_proj
      * vec4f(scene.star_center.xyz + scene.camera_up.xyz * scene.star_color.w, 1.0);
    if (out.position.w > 0.0 && starClip.w > 0.0) {
      let centre = starClip.xy / starClip.w;
      let edge = edgeClip.xy / edgeClip.w;
      let discRadius = length(edge - centre);
      let distance = length(out.position.xy / out.position.w - centre);
      sunFade = smoothstep(0.98, 1.18, distance / max(discRadius, 1e-6));
    }
    opacity = outside * inSystem * nearClip * sunFade;
  }

  let lodFade = 1.0 - smoothstep(0.05, 0.45, scene.lod_meta.x);
  out.color = vec4f(color_alpha.rgb, color_alpha.a * opacity * lodFade);
  return out;
}

@fragment
fn fs_orbit(in: OrbitOut) -> @location(0) vec4f {
  if (in.color.a <= 0.003) {
    discard;
  }
  return in.color;
}

// --- GPU-Instanced Minor-Body Belts & Trojans --------------------------------------------

struct BeltOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec4f,
};

@vertex
fn vs_belt(
  @builtin(vertex_index) index: u32,
  @location(0) orbit_a: vec4f,
  @location(1) orbit_b: vec4f,
  @location(2) color_alpha: vec4f,
) -> BeltOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];

  let radiusDisp = orbit_a.x;
  let inc = orbit_a.y;
  let asc = orbit_a.z;
  let m0 = orbit_a.w;
  let rate = orbit_b.x;
  let ecc = orbit_b.y;
  let sizeDisp = orbit_b.z;
  let bright = orbit_b.w;

  let m = m0 + rate * scene.frame_meta.x;
  let e_anom = m + ecc * sin(m);
  let r_scale = 1.0 - ecc * cos(e_anom);
  let ox = cos(e_anom) * radiusDisp * r_scale;
  let oz = sin(e_anom) * radiusDisp * r_scale;

  // Tilt about X by `inc`, then rotate around Y by `asc`.
  let ci = cos(inc);
  let si = sin(inc);
  let ty = -si * oz;
  let tz = ci * oz;

  let ca = cos(asc);
  let sa = sin(asc);
  let local_pos = vec3f(ca * ox - sa * tz, ty, sa * ox + ca * tz);
  let center = scene.star_center.xyz + local_pos;

  let dist = max(length(center), 1e-4);
  let min_px_world = (mix(1.35, 0.75, scene.lod_meta.x) * dist) / max(scene.lod_meta.y, 1.0);
  let max_px_world = (2.4 * dist) / max(scene.lod_meta.y, 1.0);
  let rock_r = min(max(sizeDisp, min_px_world), max(sizeDisp, max_px_world));

  let world = center
    + scene.camera_right.xyz * corner.x * rock_r
    + scene.camera_up.xyz * corner.y * rock_r;

  // Phase shading relative to the Sun.
  let to_sun = normalize(scene.star_center.xyz - center);
  let to_eye = normalize(-center);
  let phase = 0.55 + 0.45 * clamp(dot(to_sun, to_eye) * 0.5 + 0.5, 0.0, 1.0);
  let lod_fade = 1.0 - smoothstep(0.12, 0.60, scene.lod_meta.x);
  let near_fade = smoothstep(0.0018, 0.009, dist);

  var out: BeltOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.uv = corner;
  out.color = vec4f(color_alpha.rgb * bright * phase * 1.25, color_alpha.a * lod_fade * near_fade);
  return out;
}

@fragment
fn fs_belt(in: BeltOut) -> @location(0) vec4f {
  let d = length(in.uv);
  if (d > 1.0 || in.color.a <= 0.005) {
    discard;
  }
  let shape = smoothstep(1.0, 0.15, d);
  return vec4f(in.color.rgb, in.color.a * shape);
}

// --- Comet Coma & Anti-Solar Ion/Dust Tails ----------------------------------------------

struct CometOut {
  @builtin(position) position: vec4f,
  @location(0) local_pos: vec4f,
  @location(1) tail_tint: vec3f,
  @location(2) dust_tint: vec3f,
  // x: comaRadius, y: tailLength, z: intensity, w: fade
  @location(3) comet_info: vec4f,
};

@vertex
fn vs_comet(
  @builtin(vertex_index) index: u32,
  @location(0) center_coma: vec4f,
  @location(1) tail_dir_len: vec4f,
  @location(2) tail_tint_intensity: vec4f,
  @location(3) dust_tint_pad: vec4f,
) -> CometOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[index];

  let center = center_coma.xyz;
  let coma_r = center_coma.w;
  let tail_dir = normalize(tail_dir_len.xyz);
  let tail_len = tail_dir_len.w;

  let view_dir = normalize(-center);
  var raw_perp = cross(view_dir, tail_dir);
  let perp_len = length(raw_perp);
  let axis_x = select(
    tail_dir,
    normalize(mix(scene.camera_up.xyz, tail_dir, clamp(perp_len / 0.25, 0.0, 1.0))),
    perp_len < 0.25,
  );
  let raw_axis_y = cross(view_dir, axis_x);
  let axis_y = select(scene.camera_right.xyz, normalize(raw_axis_y), length(raw_axis_y) > 1e-4);

  let back_ext = coma_r * 3.0;
  let front_ext = max(coma_r * 3.0, tail_len);
  let half_len = 0.5 * (front_ext + back_ext);
  let center_off = 0.5 * (front_ext - back_ext);
  let half_w = max(coma_r * 3.0, tail_len * 0.22);

  let along = center_off + corner.x * half_len;
  let perp = corner.y * half_w;
  let world = center + axis_x * along + axis_y * perp;

  var out: CometOut;
  out.position = scene.view_proj * vec4f(world, 1.0);
  out.local_pos = vec4f(along, perp, corner.x, corner.y);
  out.tail_tint = tail_tint_intensity.rgb;
  out.dust_tint = dust_tint_pad.rgb;
  out.comet_info = vec4f(
    coma_r,
    tail_len,
    tail_tint_intensity.w,
    1.0 - smoothstep(0.12, 0.60, scene.lod_meta.x),
  );
  return out;
}

@fragment
fn fs_comet(in: CometOut) -> @location(0) vec4f {
  let fade = in.comet_info.w;
  if (fade <= 0.01) {
    discard;
  }
  let along = in.local_pos.x;
  let perp = in.local_pos.y;
  let quad_edge = smoothstep(1.0, 0.62, abs(in.local_pos.z)) * smoothstep(1.0, 0.58, abs(in.local_pos.w));
  if (quad_edge <= 0.002) {
    discard;
  }
  let coma_r = max(in.comet_info.x, 1e-6);
  let tail_len = max(in.comet_info.y, 1e-6);
  let intensity = in.comet_info.z;

  let r_coma = length(in.local_pos.xy) / coma_r;
  let coma = exp(-r_coma * r_coma * 1.45) * 0.85;

  let t = clamp(along / tail_len, 0.0, 1.0);
  let tail_gate = smoothstep(-coma_r * 0.4, coma_r * 0.7, along);
  let w_ion = coma_r * (0.45 + 1.5 * t);
  let ion = exp(-(perp * perp) / (w_ion * w_ion)) * pow(1.0 - t, 1.7) * tail_gate * 0.65;

  let perp_dust = perp - 0.16 * tail_len * t * t;
  let w_dust = coma_r * (0.85 + 3.0 * t);
  let dust = exp(-(perp_dust * perp_dust) / (w_dust * w_dust)) * pow(1.0 - t, 1.45) * tail_gate * 0.42;

  let col = (in.tail_tint * (coma + ion) + in.dust_tint * dust) * intensity * fade * quad_edge;
  let alpha = clamp((coma + ion + dust) * intensity * fade * quad_edge, 0.0, 1.0);
  if (alpha <= 0.004) {
    discard;
  }
  return vec4f(col, alpha);
}
