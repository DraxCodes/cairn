// Instanced 3D volumetric filament splats rendered inside the adaptive volumetric pass.
// Integrates cleanly with `volPhenomenonPipeline` radiative transfer blending:
//   color = one * src + src.alpha * dst
//   alpha = zero * src + src.alpha * dst  (storing remaining transmittance)
// Includes a 4-tap vertex optical-depth check through the focal volume's 3D density texture so
// filaments physically occlude behind thick dark dust cliffs during 360-degree orbits.

struct SplatParams {
  view_proj: mat4x4f,
  camera_pos_radius: vec4f,
  camera_right_subkind: vec4f,
  camera_up_opacity: vec4f,
  vol_box_gain: vec4f,
};

struct SplatOut {
  @builtin(position) position: vec4f,
  @location(0) atlas_uv: vec2f,
  @location(1) color_dust: vec4f,
  @location(2) density_vis: vec2f,
};

@group(0) @binding(0) var<uniform> sp: SplatParams;
@group(0) @binding(1) var splat_atlas: texture_2d<f32>;
@group(0) @binding(2) var splat_sampler: sampler;
@group(1) @binding(0) var baked_phys_tex: texture_3d<f32>;
@group(1) @binding(1) var baked_tint_tex: texture_3d<f32>;
@group(1) @binding(2) var baked_vol_sampler: sampler;
@group(1) @binding(3) var baked_hero_tex: texture_3d<f32>;
@group(1) @binding(4) var baked_hero_tint_tex: texture_3d<f32>;
@group(1) @binding(5) var baked_occ_tex: texture_3d<f32>;

fn splat_baked_basis(subkind: i32) -> mat3x3f {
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

fn splat_calibrate_swatch(c: vec3f) -> vec3f {
  return pow(max(c, vec3f(0.0)), vec3f(1.85));
}

@vertex
fn vs_nebula_splat(
  @builtin(vertex_index) vid: u32,
  @location(0) inst_pos: vec3f,
  @location(1) inst_scale: vec3f,
  @location(2) inst_rot: f32,
  @location(3) inst_col: vec3f,
  @location(4) inst_dens_tile: vec2f,
) -> SplatOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let c_uv = corners[vid];
  let subkind = i32(round(sp.camera_right_subkind.w));
  let opacity = sp.camera_up_opacity.w;
  let radius = max(sp.camera_pos_radius.w, 1e-6);

  let basis = splat_baked_basis(subkind);
  let p_world_r = basis[0] * inst_pos.x + basis[1] * inst_pos.y + basis[2] * inst_pos.z;
  let ro_r = sp.camera_pos_radius.xyz / radius;
  let p_cam_r = p_world_r - ro_r;
  let dist_r = length(p_cam_r);

  // Smooth proximity fade + horizon guard so camera fly-through never clips flat cards.
  let cam_dist_r = length(ro_r);
  let close_fade = smoothstep(0.07, 0.30, dist_r) * smoothstep(0.16, 0.55, cam_dist_r);
  var out: SplatOut;
  if (close_fade <= 0.002 || opacity <= 0.005) {
    out.position = vec4f(0.0, 0.0, 2.0, 1.0);
    out.atlas_uv = vec2f(0.0);
    out.color_dust = vec4f(0.0);
    out.density_vis = vec2f(0.0);
    return out;
  }

  // 4-tap optical-depth occlusion against the focal 3D dust volume toward the camera.
  var bg_vis = 1.0;
  let vol_box = sp.vol_box_gain.xyz;
  if (vol_box.x > 0.05 && dist_r > 0.02) {
    let inv_box = 1.0 / vol_box;
    let ro_l = vec3f(dot(ro_r, basis[0]), dot(ro_r, basis[1]), dot(ro_r, basis[2]));
    let to_cam_l = ro_l - inst_pos;
    let max_march = min(length(to_cam_l), length(vol_box) * 1.15);
    let dir_l = to_cam_l / max(length(to_cam_l), 1e-5);
    let dt = max_march * 0.22;
    var tau = 0.0;
    for (var s = 1; s <= 4; s = s + 1) {
      let sp_l = inst_pos + dir_l * (max_march * (f32(s) * 0.21));
      let uvw_b = sp_l * inv_box * 0.5 + vec3f(0.5);
      if (
        uvw_b.x > 0.01 && uvw_b.x < 0.99 &&
        uvw_b.y > 0.01 && uvw_b.y < 0.99 &&
        uvw_b.z > 0.01 && uvw_b.z < 0.99
      ) {
        let uvw = vec3f(uvw_b.x, 1.0 - uvw_b.y, uvw_b.z);
        let d_s = textureSampleLevel(baked_phys_tex, baked_vol_sampler, uvw, 0.0).r;
        tau = tau + d_s * 5.4 * dt;
      }
    }
    bg_vis = exp(-tau * 0.72);
  }

  let view_dir = p_cam_r / max(dist_r, 1e-5);
  let cam_r = sp.camera_right_subkind.xyz;
  let cam_u = sp.camera_up_opacity.xyz;
  let cs = cos(inst_rot);
  let sn = sin(inst_rot);
  let rot_uv = vec2f(c_uv.x * cs - c_uv.y * sn, c_uv.x * sn + c_uv.y * cs);
  // Subtle oblique foreshortening compensation using RZ depth scale.
  let view_z = abs(dot(view_dir, basis[2]));
  let sx = mix(inst_scale.z, inst_scale.x, 0.55 + 0.45 * view_z);
  let sy = inst_scale.y;

  let world_pos = (p_cam_r + cam_r * (rot_uv.x * sx) + cam_u * (rot_uv.y * sy)) * radius;
  out.position = sp.view_proj * vec4f(world_pos, 1.0);

  let raw_tile = max(0.0, inst_dens_tile.y);
  let tile_idx = min(15u, u32(floor(raw_tile)));
  let dust_frac = fract(raw_tile);
  let col_idx = f32(tile_idx % 4u);
  let row_idx = f32(tile_idx / 4u);
  let local_uv = clamp(c_uv * 0.5 + vec2f(0.5), vec2f(0.01), vec2f(0.99));
  out.atlas_uv = vec2f((col_idx + local_uv.x) * 0.25, (row_idx + local_uv.y) * 0.25);

  out.color_dust = vec4f(splat_calibrate_swatch(inst_col), dust_frac);
  out.density_vis = vec2f(inst_dens_tile.x * opacity, close_fade * bg_vis);
  return out;
}

@fragment
fn fs_nebula_splat(in: SplatOut) -> @location(0) vec4f {
  let vis = in.density_vis.y;
  let dens = in.density_vis.x;
  if (vis <= 0.004 || dens <= 0.002) {
    discard;
  }

  let tex = textureSampleLevel(splat_atlas, splat_sampler, in.atlas_uv, 0.0);
  let mask = tex.r * (0.45 + 0.70 * tex.g);
  if (mask <= 0.01) {
    discard;
  }

  let dust_frac = in.color_dust.w;
  let col = in.color_dust.rgb;
  let gain = max(sp.vol_box_gain.w, 1.0);

  // Dust splats absorb background radiance softly while adding dark warm umber scattering;
  // ionized filament splats emit silky volumetric light with subtle self-attenuation.
  let tau = mask * dens * mix(0.24, 0.92, dust_frac) * vis;
  let transmit = exp(-tau);
  let abs_w = 1.0 - transmit;

  let emit_strength = mix(0.38, 0.025, smoothstep(0.25, 0.78, dust_frac));
  let ridge_boost = 0.85 + 0.55 * tex.b * (1.0 - dust_frac);
  let emission = col * abs_w * emit_strength * ridge_boost * gain * 0.42;

  return vec4f(emission, transmit);
}
