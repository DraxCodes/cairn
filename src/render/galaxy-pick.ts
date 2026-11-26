/**
 * Screen-space spatial picking over the active galaxy's 60,000 nodes so every star system, nebula,
 * black hole, SMBH, supernova, rogue star, rogue planet, and megastructure in a galaxy is hoverable
 * and clickable directly on the canvas.
 */

import { sameAddress, type Address } from '../frame/address';
import type { Camera } from '../state/url-state';
import type { Galaxy } from '../universe/galaxy';
import { LY_M } from '../universe/disc';
import { MPC_M } from '../universe/layout';
import { AU_M } from '../universe/system';
import {
  classifyNode,
  galaxyDiscBasis,
  isSmbhAddress,
  rotateGalacticPosition,
  v2NodeName,
  type GalaxyRecipe,
  type NodeKind,
} from '../universe/v2';
import { cameraBasis, FOV_Y_RAD, type Vec3 } from './camera';

export interface GalaxyNodeHit {
  readonly address: Address;
  readonly kind: NodeKind;
  readonly name: string;
  readonly subtitle: string;
  readonly distanceM: number;
  readonly screenX: number;
  readonly screenY: number;
}

function formatPickDistance(metres: number): string {
  const mpc = metres / MPC_M;
  if (mpc >= 0.1) return `${mpc.toFixed(2)} Mpc`;
  const ly = metres / LY_M;
  if (ly >= 0.05) return `${ly.toFixed(1)} ly`;
  return `${(metres / AU_M).toFixed(1)} AU`;
}

function formatKindLabel(address: Address, kind: NodeKind): string {
  if (isSmbhAddress(address)) return 'supermassive black hole';
  return kind;
}

/**
 * Pick the nearest galaxy node under `(pointerX, pointerY)` in device pixels.
 * Evaluates exact current rotated positions when `recipe` is supplied, matching `galaxy.wgsl`.
 */
export function pickGalaxyNode(
  galaxy: Galaxy,
  seed: string,
  recipe: GalaxyRecipe | null,
  camera: Camera,
  viewportWidthPx: number,
  viewportHeightPx: number,
  pointerXPx: number,
  pointerYPx: number,
  timeS: number = 0,
  nodeOffsetM: Vec3 = { x: 0, y: 0, z: 0 },
  pickRadiusPx: number = 14,
): GalaxyNodeHit | null {
  if (viewportWidthPx <= 0 || viewportHeightPx <= 0 || galaxy.stars.length === 0) {
    return null;
  }

  const focalPx = viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));
  const halfW = viewportWidthPx * 0.5;
  const halfH = viewportHeightPx * 0.5;
  const basis = cameraBasis(camera.yaw, camera.pitch);

  const eyeX = nodeOffsetM.x + camera.x;
  const eyeY = nodeOffsetM.y + camera.y;
  const eyeZ = nodeOffsetM.z + camera.z;

  const discNormal = recipe ? galaxyDiscBasis(recipe.orientation).normal : null;
  const spinActive = Boolean(recipe && discNormal && timeS !== 0);

  // Pick cone tolerance squared in tangent-angle units (`pickRadiusPx / focalPx`).
  const maxTan = pickRadiusPx / Math.max(1, focalPx);

  let bestScore = Infinity;
  let bestIdx = -1;
  let bestDist = 0;
  let bestScreenX = 0;
  let bestScreenY = 0;

  for (let i = 0; i < galaxy.stars.length; i += 1) {
    const raw = galaxy.stars[i]!;
    const pos =
      spinActive && recipe && discNormal
        ? rotateGalacticPosition(raw, galaxy.centre, discNormal, galaxy.radius, timeS)
        : raw;

    const dx = pos.x - eyeX;
    const dy = pos.y - eyeY;
    const dz = pos.z - eyeZ;
    const camDot = dx * basis.forward.x + dy * basis.forward.y + dz * basis.forward.z;
    if (camDot <= 0) continue;

    const dist = Math.hypot(dx, dy, dz);
    // Skip the star/node the camera is currently orbiting right on top of.
    if (dist < 1e10) continue;

    const rightDot = dx * basis.right.x + dy * basis.right.y + dz * basis.right.z;
    const upDot = dx * basis.up.x + dy * basis.up.y + dz * basis.up.z;

    const screenX = halfW + (rightDot / camDot) * focalPx;
    const screenY = halfH - (upDot / camDot) * focalPx;
    const dPx = Math.hypot(screenX - pointerXPx, screenY - pointerYPx);
    if (dPx > pickRadiusPx) continue;

    // Slight score advantage for bright/special landmarks while primarily favouring cursor closeness.
    const angErr = dPx / Math.max(1, pickRadiusPx);
    const brightBias = 1 - Math.min(0.28, raw.brightness * 0.25);
    const specialBias = isSmbhAddress(raw.address) ? 0.72 : 1;
    const score = (angErr + 0.04 * (maxTan > 0 ? 1 : 0)) * brightBias * specialBias;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
      bestDist = dist;
      bestScreenX = screenX;
      bestScreenY = screenY;
    }
  }

  if (bestIdx < 0) return null;
  const chosen = galaxy.stars[bestIdx]!;
  // Home anchor star (`v2/0.0.0.0`) resolves cleanly as its `v2/0.0.0.0.0.0` system node.
  const addr: Address =
    chosen.home && sameAddress(chosen.address, { version: 2, levels: [0, 0, 0, 0] })
      ? { version: 2, levels: [0, 0, 0, 0, 0, 0] }
      : chosen.address;
  const kind: NodeKind = chosen.home ? 'star-system' : classifyNode(seed, addr);
  const name = v2NodeName(seed, addr, kind);

  return {
    address: addr,
    kind,
    name,
    subtitle: `${formatKindLabel(addr, kind)} · ${formatPickDistance(bestDist)}`,
    distanceM: bestDist,
    screenX: bestScreenX,
    screenY: bestScreenY,
  };
}
