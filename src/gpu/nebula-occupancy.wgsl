// Generates a 32^3 dilated empty-space occupancy grid (rgba8unorm) from any 3D physical nebula volume.

@group(0) @binding(0) var phys_tex: texture_3d<f32>;
@group(0) @binding(1) var occ_out: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= 32u || gid.y >= 32u || gid.z >= 32u) {
    return;
  }
  let dims = vec3i(textureDimensions(phys_tex, 0));
  let c0 = (vec3i(gid) * dims) / 32;
  let c1 = max(c0 + vec3i(1), ((vec3i(gid) + vec3i(1)) * dims + vec3i(31)) / 32);
  let lo = max(c0 - vec3i(1), vec3i(0));
  let hi = min(c1 + vec3i(1), dims);

  var max_d = 0.0;
  for (var z = lo.z; z < hi.z; z = z + 1) {
    for (var y = lo.y; y < hi.y; y = y + 1) {
      for (var x = lo.x; x < hi.x; x = x + 1) {
        let s = textureLoad(phys_tex, vec3i(x, y, z), 0);
        max_d = max(max_d, s.r + s.g);
      }
    }
  }
  let v = clamp(max_d, 0.0, 1.0);
  textureStore(occ_out, vec3i(gid), vec4f(v, v, v, 1.0));
}
