// One instanced additive impostor per star, accumulated into an offscreen HDR buffer and
// soft-shoulder tone-mapped onto the swapchain before the orrery renders.
//
// Positions arrive **camera-relative** in display units (1 unit = the orrery's outermost orbit).
// The CPU has already subtracted the camera in double precision (ADR-0008); nothing absolute is
// reachable from this shader. The quad is built from the camera's right/up basis, so every
// impostor faces the eye without a per-instance orientation buffer.
//
// The galaxy is static this layer (issue 04 D7), so `frame_info.w` carries time while `z` holds
// the per-seed apparent-area exposure compensation (`1.0` at `lod === 0`). Depth is untested and
// unwritten: the galaxy is behind the orrery and is drawn first.

struct Galaxy {
  view_proj: mat4x4f,
  camera_right: vec4f,
  camera_up: vec4f,
  // x: the sprite's resolve (0 = boot dust band, 1 = resolved star), y: gain, z: exposure
  // (1.0 at resolve 0), w: time.
  // (`meta` is a reserved word in WGSL, not just a name clash.)
  frame_info: vec4f,
  // xyz: camera-relative galactic centre (display units), w: galaxy radius (display units).
  disc_centre_radius: vec4f,
  // xyz: disc plane unit normal, w: core angular drift speed (rad/s; 0 disables rotation).
  disc_normal_spin: vec4f,
};

@group(0) @binding(0) var<uniform> galaxy: Galaxy;
@group(1) @binding(0) var<uniform> sky_params: SkyParams;
@group(2) @binding(0) var noise_lut: texture_3d<f32>;
@group(2) @binding(1) var noise_sampler: sampler;
@group(3) @binding(0) var galaxy_hdr: texture_2d<f32>;

struct StarOut {
  @builtin(position) position: vec4f,
  // rgb: the star's linear colour; a: the crossfade's reveal for this star.
  @location(0) color: vec4f,
  // -1..1 corner of the billboard quad.
  @location(1) uv: vec2f,
};

@vertex
fn vs_star(
  @builtin(vertex_index) vertex_index: u32,
  // Per instance: camera-relative centre (display units) and the quad's world-space radius.
  @location(0) center: vec3f,
  @location(1) radius: f32,
  @location(2) color: vec4f,
) -> StarOut {
  if (color.a <= 0.0001) {
    var out: StarOut;
    out.position = vec4f(2.0, 2.0, 2.0, 1.0);
    out.color = vec4f(0.0);
    out.uv = vec2f(0.0);
    return out;
  }

  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[vertex_index];

  var rotated_center = center;
  var scaled_radius = radius;
  let spin = galaxy.disc_normal_spin.w;
  let disc_r = galaxy.disc_centre_radius.w;
  if (spin != 0.0 && disc_r > 0.0) {
    let inv_disc_r = 1.0 / disc_r;
    let c = galaxy.disc_centre_radius.xyz;
    let n = normalize(galaxy.disc_normal_spin.xyz);
    let rel = center - c;
    let axial = dot(n, rel);
    let rel_perp = rel - n * axial;
    let r_norm = length(rel_perp) * inv_disc_r;
    if (r_norm > 1e-5) {
      let r_core = 0.14;
      let r_clamp = max(r_norm, 0.015);
      let omega = spin * (r_core * tanh(r_clamp / r_core)) / r_clamp;
      let angle = omega * galaxy.frame_info.w;
      let ca = cos(angle);
      let sa = sin(angle);
      rotated_center = c + n * axial + rel_perp * ca + cross(n, rel_perp) * sa;
      let orig_dist = max(length(center) * inv_disc_r, 1e-12);
      let rot_dist = length(rotated_center) * inv_disc_r;
      scaled_radius = radius * (rot_dist / orig_dist);
    }
  }

  let world = rotated_center
    + galaxy.camera_right.xyz * corner.x * scaled_radius
    + galaxy.camera_up.xyz * corner.y * scaled_radius;

  var out: StarOut;
  let clip_pos = galaxy.view_proj * vec4f(world, 1.0);
  out.position = clip_pos;
  out.uv = corner;

  // Attenuate distant Milky Way stars behind the in-galaxy molecular dust band (`sky-dust.wgsl`),
  // while leaving nearby foreground stars (`< ~400 ly`) unextinguished in front of the Great Rift.
  var star_color = color;
  if (spin != 0.0 && disc_r > 0.0 && sky_params.camera_pos.w >= 1.5) {
    let c = galaxy.disc_centre_radius.xyz;
    let n = normalize(galaxy.disc_normal_spin.xyz);
    let rel = rotated_center - c;
    let axial = dot(n, rel);
    let rel_perp = rel - n * axial;
    let r_norm = length(rel_perp) / disc_r;
    let wave_w = smoothstep(0.18, 0.35, r_norm);
    if (wave_w > 0.001) {
      let g_u_raw = sky_params.gal_u.xyz - n * dot(sky_params.gal_u.xyz, n);
      let g_u = normalize(select(vec3f(1.0, 0.0, 0.0), g_u_raw, dot(g_u_raw, g_u_raw) > 1e-6));
      let g_v = cross(g_u, n);
      let u_r = dot(rel_perp, g_u);
      let v_r = dot(rel_perp, g_v);
      let pat_a = spin * 0.28 * galaxy.frame_info.w;
      let cp = cos(pat_a);
      let sp = sin(pat_a);
      let up = u_r * cp - v_r * sp;
      let vp = u_r * sp + v_r * cp;
      let pitch = clamp(sky_params.gal_cam_pos.w, 1.2, 4.0);
      let arm_wave = 0.5 + 0.5 * cos((atan2(vp, up) - log(max(r_norm, 0.045)) * pitch) * sky_params.camera_pos.w);
      let mod_gain = mix(1.0, 0.90 + 0.16 * arm_wave, wave_w);
      star_color = vec4f(star_color.rgb * mod_gain, star_color.a);
    }
  }
  let center_len = length(rotated_center);
  if (
    sky_params.cam_forward.w > 0.001 &&
    center_len > 1e-9 &&
    clip_pos.w > 0.0 &&
    abs(clip_pos.x) <= clip_pos.w * 1.25 &&
    abs(clip_pos.y) <= clip_pos.w * 1.25
  ) {
    let max_dist_gal = select(10.0, center_len / disc_r, disc_r > 0.0);
    let local_bubble = smoothstep(0.005, 0.025, max_dist_gal);
    if (local_bubble > 0.001) {
      let trans = eval_milky_way_dust_trans(
        rotated_center / center_len,
        max_dist_gal,
        sky_params,
        noise_lut,
        noise_sampler,
      );
      star_color = vec4f(star_color.rgb * mix(vec3f(1.0), trans, local_bubble), star_color.a);
    }
  }
  out.color = star_color;
  return out;
}

@fragment
fn fs_star(in: StarOut) -> @location(0) vec4f {
  let d = length(in.uv);
  if (d > 1.0) {
    discard;
  }

  // Two profiles, blended by `frame_info.x` (the sprite's `resolve`, *not* `lod`):
  //
  // - `wide` is the boot sprite: 28% of peak intensity spread across a 9.7 px quad, so the 55k
  //   disc stars overlap into the smooth dust band behind the orrery (ADR-0015 pins that frame).
  // - `tight` is a resolved star: a luminous core that reaches half intensity inside ~0.3 of the
  //   quad, plus a small `(1−r²)⁴` halo that bridges a gap at full density without filling the
  //   space between stars.
  //
  // At `resolve` 0 every star is the wide sprite on the wide footprint and Layer 2's frame is
  // bit-for-bit what it was. At `resolve` 1 every star is a resolved point. The CPU keeps the flux
  // constant across the blend (`galaxyGain`), so the band does not brighten or dim as it resolves.
  //
  // The blend keys on `resolve` rather than `lod` because `lod` falls to 0 when the camera enters
  // the disc: keying on it meant flying inward reverted every star to the 9.7 px boot blob and the
  // approach dissolved into grain. `resolve` never falls once the camera has left the system.
  let r = clamp(d, 0.0, 1.0);
  let edge = 1.0 - r * r;
  let w = edge * edge;
  let sprite = clamp(galaxy.frame_info.x, 0.0, 1.0);

  let wide = exp(-r * r * 3.2) * w * 0.72 + w * 0.28;
  let tight = exp(-r * r * 7.5) * w * 0.93 + w * w * 0.07;
  let shape = mix(wide, tight, sprite);

  // Additive into rgba16float HDR: alpha is the reveal, not opacity.
  let intensity = in.color.a * galaxy.frame_info.y * galaxy.frame_info.z;
  return vec4f(in.color.rgb * intensity * shape, 1.0);
}

@vertex
fn vs_composite(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  return vec4f(corners[index], 0.0, 1.0);
}

@fragment
fn fs_composite(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let hdr = textureLoad(galaxy_hdr, vec2i(frag.xy), 0).rgb;
  let lum = dot(hdr, vec3f(0.2126, 0.7152, 0.0722));
  if (lum <= 1e-6) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }

  let sprite = clamp(galaxy.frame_info.x, 0.0, 1.0);
  // Galaxy-only soft-shoulder HDR tone curve:
  // - Exact linear identity below `knee` (lanes, faint stars, and boot dust band untouched).
  // - At `resolve == 0`, matches the pinned Layer 2 baseline bit-for-bit (`ceil_lum = 0.79`, `peak = 0.93`).
  // - At resolved scales, lifts photographic headroom slightly while rolling bulge highlights to warm ivory.
  let knee = 0.38;
  let ceil_lum = mix(0.79, 0.86, sprite);
  var mapped_lum = lum;
  if (lum > knee) {
    let excess = lum - knee;
    let headroom = ceil_lum - knee;
    mapped_lum = knee + headroom * (excess / (excess + headroom));
  }

  var color = hdr * (mapped_lum / lum);

  // Photographic warm-ivory highlight roll-off in the core only: avoids harsh per-channel
  // orange-to-yellow clipping while preserving arm/lane hue separation in mid-tones.
  let desat_lo = mix(0.75, 0.45, sprite);
  let desat_hi = mix(4.5, 2.8, sprite);
  let desat_max = mix(0.55, 0.72, sprite);
  let desat = smoothstep(desat_lo, desat_hi, lum) * desat_max;
  let warm_core = mix(vec3f(1.0, 0.94, 0.82), vec3f(1.0, 0.96, 0.90), sprite) * mapped_lum;
  color = mix(color, warm_core, desat);

  // Convert perceptual curve to linear scene HDR while giving dense galactic cores/stars smooth
  // HDR headroom so AgX + bloom give luminous cores without lifting faint spiral lanes.
  let lin_color = pow(max(color, vec3f(0.0)), vec3f(2.05));
  let hdr_excess = max(0.0, lum - 0.55);
  let core_boost = 1.0 + 1.85 * (hdr_excess / (hdr_excess + 1.6)) * (0.35 + 0.65 * sprite);
  color = lin_color * core_boost;

  // Premultiplied-alpha optical depth gated by the sprite's resolve: at resolve 0 or in dark
  // lanes, alpha is 0 (pure additive over sky); in the dense luminous core once the field is
  // resolved, background infinity stars are occluded behind the bulge so they never poke clipped
  // 1 px pinpricks through it.
  let band_w = clamp(sky_params.cam_forward.w, 0.0, 1.0);
  let core_alpha = smoothstep(0.08, 0.48, mapped_lum) * sprite * (1.0 - 0.82 * band_w);
  return vec4f(color, core_alpha);
}
