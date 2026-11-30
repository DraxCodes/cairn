// Dust-occluded 3D embedded nebula star nursery pass.
// Evaluates a 6-tap optical-depth raymarch from each 3D star toward the camera inside the active
// 3D dust density volume (`baked_phys_tex`), applying wavelength-dependent extinction & reddening.
// Renders crisp pinpoint cores, soft halos, and thin 4-point diffraction spikes on bright supergiants.

struct StarPassParams {
  view_proj: mat4x4f,
  // xyz: camera position relative to nebula center in display units (m), w: nebula radius (m)
  camera_pos_radius: vec4f,
  // xyz: camera right, w: subkindCode (7 = horsehead)
  camera_right_subkind: vec4f,
  // xyz: camera up, w: scene opacity
  camera_up_opacity: vec4f,
  // xyz: vol_box half-extents in R, w: 1 if baked/procedural volume active else 0
  vol_box_active: vec4f,
  // xy: pixel scale (1 / viewportHeight), z: near cutoff, w: unused
  screen_meta: vec4f,
};

struct NebulaStarOut {
  @builtin(position) position: vec4f,
  @location(0) local_xy: vec2f,
  @location(1) color_hdr: vec3f,
  @location(2) spike_w: f32,
};

@group(0) @binding(0) var<uniform> np: StarPassParams;
@group(1) @binding(0) var baked_phys_tex: texture_3d<f32>;
@group(1) @binding(1) var baked_tint_tex: texture_3d<f32>;
@group(1) @binding(2) var baked_vol_sampler: sampler;
@group(1) @binding(3) var baked_hero_tex: texture_3d<f32>;
@group(1) @binding(4) var baked_hero_tint_tex: texture_3d<f32>;
@group(1) @binding(5) var baked_occ_tex: texture_3d<f32>;

fn star_baked_basis(subkind: i32) -> mat3x3f {
  let hero_yaw = select(0.42, 0.14, subkind == 7);
  let hero_pitch = select(-0.26, -0.08, subkind == 7);
  let fz = normalize(vec3f(
    sin(hero_yaw) * cos(hero_pitch),
    -sin(hero_pitch),
    cos(hero_yaw) * cos(hero_pitch),
  ));
  let fx = normalize(cross(vec3f(0.0, 1.0, 0.0), fz));
  let fy = normalize(cross(fz, fx));
  return mat3x3f(fx, fy, fz);
}

@vertex
fn vs_nebula_star(
  @builtin(vertex_index) vid: u32,
  @location(0) star_rel_pos_r: vec3f,
  @location(1) star_col: vec3f,
  @location(2) star_bright_size: vec2f,
) -> NebulaStarOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let uv = corners[vid];
  let radius = max(np.camera_pos_radius.w, 1e-6);
  let opacity = np.camera_up_opacity.w;
  let rel_cam_r = np.camera_pos_radius.xyz / radius;
  let p_cam_r = star_rel_pos_r - rel_cam_r;
  let dist_r = length(p_cam_r);

  var out: NebulaStarOut;
  let near_vis = smoothstep(0.015, 0.08, dist_r);
  let far_vis = smoothstep(13.5, 4.2, length(rel_cam_r));
  let brightness = star_bright_size.x;
  let size_mult = star_bright_size.y;

  // 8-tap optical depth march through `baked_phys_tex` toward the camera.
  var extinction = vec3f(1.0);
  if (np.vol_box_active.w > 0.5 && dist_r > 0.01) {
    let subkind = i32(round(np.camera_right_subkind.w));
    let basis = star_baked_basis(subkind);
    let star_l = vec3f(dot(star_rel_pos_r, basis[0]), dot(star_rel_pos_r, basis[1]), dot(star_rel_pos_r, basis[2]));
    let ro_l = vec3f(dot(rel_cam_r, basis[0]), dot(rel_cam_r, basis[1]), dot(rel_cam_r, basis[2]));
    let to_cam = ro_l - star_l;
    let total_d = length(to_cam);
    let vol_box = max(np.vol_box_active.xyz, vec3f(0.1));
    let inv_box = 1.0 / vol_box;
    let march_d = min(total_d, length(vol_box) * 1.45);
    let dir_l = to_cam / max(total_d, 1e-5);
    let step_d = march_d / 8.0;
    var tau = 0.0;
    for (var s = 0; s < 8; s = s + 1) {
      let sp = star_l + dir_l * ((f32(s) + 0.5) * step_d);
      let uvw_b = sp * inv_box * 0.5 + vec3f(0.5);
      if (
        uvw_b.x > 0.005 && uvw_b.x < 0.995 &&
        uvw_b.y > 0.005 && uvw_b.y < 0.995 &&
        uvw_b.z > 0.005 && uvw_b.z < 0.995
      ) {
        let uvw = vec3f(uvw_b.x, 1.0 - uvw_b.y, uvw_b.z);
        let ds = textureSampleLevel(baked_phys_tex, baked_vol_sampler, uvw, 0.0).r;
        tau = tau + ds * 9.5 * step_d;
      }
    }
    // Realistic astronomical dust extinction + reddening (blue extinguishes faster than red).
    extinction = exp(-tau * vec3f(0.58, 0.88, 1.38));
  }

  let lum_factor = (0.30 + 1.45 * pow(brightness, 2.1)) * near_vis * far_vis * opacity;
  let ext_col = star_col * extinction * lum_factor;
  if (max(ext_col.r, max(ext_col.g, ext_col.b)) <= 0.004) {
    out.position = vec4f(0.0, 0.0, 2.0, 1.0);
    out.local_xy = vec2f(0.0);
    out.color_hdr = vec3f(0.0);
    out.spike_w = 0.0;
    return out;
  }

  let center_clip = np.view_proj * vec4f(p_cam_r * radius, 1.0);
  if (center_clip.w <= 0.0) {
    out.position = vec4f(0.0, 0.0, 2.0, 1.0);
    out.local_xy = vec2f(0.0);
    out.color_hdr = vec3f(0.0);
    out.spike_w = 0.0;
    return out;
  }

  let is_supergiant = brightness > 0.94 && min(extinction.r, extinction.b) > 0.25;
  let px_h = np.screen_meta.x;
  let aspect_inv = np.screen_meta.y;
  let radius_px = select(1.8 + 2.8 * brightness * size_mult, 11.0 * size_mult, is_supergiant);
  let ndc_off = vec2f(uv.x * radius_px * px_h * 2.0 * aspect_inv, uv.y * radius_px * px_h * 2.0);

  out.position = vec4f(center_clip.xy + ndc_off * center_clip.w, center_clip.z, center_clip.w);
  out.local_xy = uv;
  out.color_hdr = ext_col;
  out.spike_w = select(0.0, smoothstep(0.94, 0.995, brightness) * extinction.g, is_supergiant);
  return out;
}

@fragment
fn fs_nebula_star(in: NebulaStarOut) -> @location(0) vec4f {
  let r2 = dot(in.local_xy, in.local_xy);
  if (r2 > 1.0) {
    discard;
  }

  let core = exp(-r2 * 44.0) * 2.2;
  let halo = exp(-r2 * 7.5) * 0.14;
  var spike = 0.0;
  if (in.spike_w > 0.01) {
    let sx = abs(in.local_xy.x);
    let sy = abs(in.local_xy.y);
    let h_arm = exp(-sy * 34.0) * exp(-sx * 2.4);
    let v_arm = exp(-sx * 34.0) * exp(-sy * 2.4);
    spike = (h_arm + v_arm) * 0.42 * in.spike_w;
  }

  let core_tint = mix(in.color_hdr, vec3f(max(in.color_hdr.r, max(in.color_hdr.g, in.color_hdr.b))), 0.62);
  let rgb = core_tint * core + in.color_hdr * (halo + spike);
  return vec4f(rgb, 1.0);
}
