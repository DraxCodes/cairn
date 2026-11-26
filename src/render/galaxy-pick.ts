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
  resolveNebulaPoi,
  rotateGalacticPosition,
  v2KindOf,
  v2NodeName,
  type GalaxyRecipe,
  type NodeKind,
} from '../universe/v2';
import { cameraBasis, FOV_Y_RAD, type Vec3 } from './camera';

export interface PickablePhenomenon {
  readonly address: Address;
  readonly kind: NodeKind;
  readonly name: string;
  readonly subtitle: string;
  readonly offsetM: Vec3;
  readonly radiusM: number;
}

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
  nearbyPhenomena: readonly PickablePhenomenon[] = [],
): GalaxyNodeHit | null {
  if (viewportWidthPx <= 0 || viewportHeightPx <= 0 || galaxy.stars.length === 0) {
    return null;
  }

  const focalPx = viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));
  const halfW = viewportWidthPx * 0.5;
  const halfH = viewportWidthPx > 0 ? viewportHeightPx * 0.5 : 0;
  const basis = cameraBasis(camera.yaw, camera.pitch);

  const eyeX = nodeOffsetM.x + camera.x;
  const eyeY = nodeOffsetM.y + camera.y;
  const eyeZ = nodeOffsetM.z + camera.z;

  const discNormal = recipe ? galaxyDiscBasis(recipe.orientation).normal : null;
  const spinActive = Boolean(recipe && discNormal && timeS !== 0);

  let bestScore = Infinity;
  let bestIdx = -1;
  let bestDist = 0;
  let bestScreenX = 0;
  let bestScreenY = 0;
  let bestIsBody = false;

  for (let i = 0; i < galaxy.stars.length; i += 1) {
    const raw = galaxy.stars[i]!;
    if (raw.ambient) continue;

    const isBody = v2KindOf(raw.address) === 'body';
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
    const effectiveRadiusPx = isBody ? pickRadiusPx * 1.35 : pickRadiusPx;
    const dPx = Math.hypot(screenX - pointerXPx, screenY - pointerYPx);
    if (dPx > effectiveRadiusPx) continue;

    // Favour foreground stars/POIs over distant background stars along the same ray.
    const angErr = dPx / Math.max(1, effectiveRadiusPx);
    const distLy = Math.max(1e-4, dist / LY_M);
    const distFactor = Math.min(1, Math.log10(distLy + 1) / 5);
    const brightBias = 1 - Math.min(0.28, raw.brightness * 0.25);
    const specialBias = isSmbhAddress(raw.address) ? 0.72 : 1;
    const poiBias = isBody ? 0.62 : 1;
    const score =
      angErr * 0.55 * brightBias * specialBias * poiBias + 0.52 * distFactor * specialBias * poiBias;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
      bestDist = dist;
      bestScreenX = screenX;
      bestScreenY = screenY;
      bestIsBody = isBody;
    }
  }

  let phenomHit: GalaxyNodeHit | null = null;
  let bestPhenomScore = Infinity;
  const maxCloudHitPx = Math.min(viewportWidthPx, viewportHeightPx) * 0.16;
  for (const p of nearbyPhenomena) {
    const dx = p.offsetM.x - camera.x;
    const dy = p.offsetM.y - camera.y;
    const dz = p.offsetM.z - camera.z;
    const camDot = dx * basis.forward.x + dy * basis.forward.y + dz * basis.forward.z;
    if (camDot <= 0) continue;

    const dist = Math.hypot(dx, dy, dz);
    // Once inside the cloud itself, yield cursor picking to its interior stars and POIs.
    if (dist < p.radiusM * 1.15) continue;

    const rightDot = dx * basis.right.x + dy * basis.right.y + dz * basis.right.z;
    const upDot = dx * basis.up.x + dy * basis.up.y + dz * basis.up.z;
    const screenX = halfW + (rightDot / camDot) * focalPx;
    const screenY = halfH - (upDot / camDot) * focalPx;
    const screenRadiusPx = (p.radiusM / camDot) * focalPx;
    const hitRadiusPx = Math.max(pickRadiusPx, Math.min(screenRadiusPx * 0.58, maxCloudHitPx));
    const dPx = Math.hypot(screenX - pointerXPx, screenY - pointerYPx);
    if (dPx > hitRadiusPx) continue;

    const distLy = Math.max(1e-4, dist / LY_M);
    const distFactor = Math.min(1, Math.log10(distLy + 1) / 5);
    const score = (dPx / Math.max(1, hitRadiusPx)) * 0.6 + distFactor * 0.4;
    if (score < bestPhenomScore) {
      bestPhenomScore = score;
      phenomHit = {
        address: p.address,
        kind: p.kind,
        name: p.name,
        subtitle: `${p.subtitle} · ${formatPickDistance(dist)}`,
        distanceM: dist,
        screenX,
        screenY,
      };
    }
  }

  if (bestIdx >= 0 && (!phenomHit || bestIsBody || bestDist <= phenomHit.distanceM * 2.2)) {
    const chosen = galaxy.stars[bestIdx]!;
    // Home anchor star (`v2/0.0.0.0`) resolves cleanly as its `v2/0.0.0.0.0.0` system node.
    const addr: Address =
      chosen.home && sameAddress(chosen.address, { version: 2, levels: [0, 0, 0, 0] })
        ? { version: 2, levels: [0, 0, 0, 0, 0, 0] }
        : chosen.address;

    if (v2KindOf(addr) === 'body') {
      const poi = resolveNebulaPoi(seed, addr);
      if (poi) {
        const hitKind: NodeKind =
          poi.kind === 'bok-globule' || poi.kind === 'herbig-haro' || poi.kind === 'landmark'
            ? 'nebula'
            : 'rogue-star';
        return {
          address: addr,
          kind: hitKind,
          name: poi.name,
          subtitle: `${poi.subtitle} · ${formatPickDistance(bestDist)}`,
          distanceM: bestDist,
          screenX: bestScreenX,
          screenY: bestScreenY,
        };
      }
    }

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

  return phenomHit;
}
