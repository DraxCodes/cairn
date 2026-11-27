/**
 * Screen-space spatial picking over the active galaxy's 60,000 nodes so every star system, nebula,
 * black hole, SMBH, supernova, rogue star, rogue planet, and megastructure in a galaxy is hoverable
 * and clickable directly on the canvas.
 *
 * Uses a flat TypedArray star index + precomputed Rodrigues rotation kinematics and a reusable
 * 64x36 screen-space uniform grid cache so repeated hover queries at the same camera/time bucket
 * run in O(1) cell lookups instead of scanning 60k stars per pointermove.
 */

import { sameAddress, type Address } from '../frame/address';
import type { Camera } from '../state/url-state';
import {
  V2_GALAXY_TIER_STARS,
  hasSuppressedSyntheticLocal,
  type Galaxy,
} from '../universe/galaxy';
import { LY_M } from '../universe/disc';
import { MPC_M } from '../universe/layout';
import { AU_M } from '../universe/system';
import {
  classifyNode,
  galacticAngularVelocity,
  galaxyDiscBasis,
  isSmbhAddress,
  resolveNebulaPoi,
  v2KindOf,
  v2NodeName,
  wrapSpinTimeS,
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

const GRID_COLS = 64;
const GRID_ROWS = 36;
const GRID_CELLS = GRID_COLS * GRID_ROWS;
const GRID_MARGIN_PX = 64;
const FLAG_AMBIENT = 1;
const FLAG_BODY = 2;
const FLAG_SMBH = 4;
const FLAG_LANDMARK = 8;
const MIN_PICK_DIST_SQ = 1e20;
const TAN_HALF_FOV_Y = Math.tan(FOV_Y_RAD / 2);

interface GalaxyPickIndex {
  readonly count: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly z: Float64Array;
  readonly brightness: Float32Array;
  readonly flags: Uint8Array;

  // Precomputed rotation kinematics (keyed by orientationKey)
  orientationKey: string;
  ringCx: Float64Array | null;
  ringCy: Float64Array | null;
  ringCz: Float64Array | null;
  px: Float64Array | null;
  py: Float64Array | null;
  pz: Float64Array | null;
  cx: Float64Array | null;
  cy: Float64Array | null;
  cz: Float64Array | null;
  omega: Float64Array | null;

  // Reusable 2D screen-space grid cache
  gridKey: string;
  readonly cellHead: Int32Array;
  readonly nextStar: Int32Array;
  readonly screenX: Float32Array;
  readonly screenY: Float32Array;
  readonly dist: Float64Array;
}

const pickIndexCache = new WeakMap<Galaxy, GalaxyPickIndex>();

function getOrBuildPickIndex(galaxy: Galaxy): GalaxyPickIndex {
  const existing = pickIndexCache.get(galaxy);
  const count = galaxy.stars.length;
  if (existing && existing.count === count) {
    return existing;
  }

  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const z = new Float64Array(count);
  const brightness = new Float32Array(count);
  const flags = new Uint8Array(count);

  const suppressSyntheticLocal = hasSuppressedSyntheticLocal(galaxy);
  const localLimit = suppressSyntheticLocal
    ? V2_GALAXY_TIER_STARS[galaxy.tier].local
    : 0;

  for (let i = 0; i < count; i += 1) {
    const s = galaxy.stars[i]!;
    x[i] = s.x;
    y[i] = s.y;
    z[i] = s.z;
    brightness[i] = s.brightness;
    let f = 0;
    if (
      s.ambient ||
      (suppressSyntheticLocal && !s.home && !s.catalogBulk && !s.landmark && i <= localLimit)
    ) {
      f |= FLAG_AMBIENT;
    }
    if (v2KindOf(s.address) === 'body') f |= FLAG_BODY;
    if (isSmbhAddress(s.address)) f |= FLAG_SMBH;
    if (s.landmark) f |= FLAG_LANDMARK;
    flags[i] = f;
  }

  const cellHead = new Int32Array(GRID_CELLS);
  cellHead.fill(-1);
  const nextStar = new Int32Array(count);
  nextStar.fill(-1);

  const index: GalaxyPickIndex = {
    count,
    x,
    y,
    z,
    brightness,
    flags,
    orientationKey: '',
    ringCx: null,
    ringCy: null,
    ringCz: null,
    px: null,
    py: null,
    pz: null,
    cx: null,
    cy: null,
    cz: null,
    omega: null,
    gridKey: '',
    cellHead,
    nextStar,
    screenX: new Float32Array(count),
    screenY: new Float32Array(count),
    dist: new Float64Array(count),
  };

  pickIndexCache.set(galaxy, index);
  return index;
}

function ensureRotationKinematics(index: GalaxyPickIndex, galaxy: Galaxy, recipe: GalaxyRecipe): void {
  const ori = recipe.orientation;
  const oKey = `${ori.tiltRad},${ori.yawRad},${ori.rollRad},${galaxy.radius}`;
  if (index.orientationKey === oKey && index.omega) return;

  const count = index.count;
  const normal = galaxyDiscBasis(ori).normal;
  const nx = normal.x;
  const ny = normal.y;
  const nz = normal.z;
  const gcx = galaxy.centre.x;
  const gcy = galaxy.centre.y;
  const gcz = galaxy.centre.z;
  const invRadius = galaxy.radius > 0 ? 1 / galaxy.radius : 0;

  const ringCx = index.ringCx ?? new Float64Array(count);
  const ringCy = index.ringCy ?? new Float64Array(count);
  const ringCz = index.ringCz ?? new Float64Array(count);
  const pxArr = index.px ?? new Float64Array(count);
  const pyArr = index.py ?? new Float64Array(count);
  const pzArr = index.pz ?? new Float64Array(count);
  const cxArr = index.cx ?? new Float64Array(count);
  const cyArr = index.cy ?? new Float64Array(count);
  const czArr = index.cz ?? new Float64Array(count);
  const omega = index.omega ?? new Float64Array(count);

  const sx = index.x;
  const sy = index.y;
  const sz = index.z;

  for (let i = 0; i < count; i += 1) {
    const rx = sx[i]! - gcx;
    const ry = sy[i]! - gcy;
    const rz = sz[i]! - gcz;
    const axial = rx * nx + ry * ny + rz * nz;
    const px = rx - nx * axial;
    const py = ry - ny * axial;
    const pz = rz - nz * axial;
    const rNorm = Math.sqrt(px * px + py * py + pz * pz) * invRadius;

    ringCx[i] = gcx + nx * axial;
    ringCy[i] = gcy + ny * axial;
    ringCz[i] = gcz + nz * axial;
    pxArr[i] = px;
    pyArr[i] = py;
    pzArr[i] = pz;
    cxArr[i] = ny * pz - nz * py;
    cyArr[i] = nz * px - nx * pz;
    czArr[i] = nx * py - ny * px;
    omega[i] = rNorm < 1e-5 || invRadius <= 0 ? 0 : galacticAngularVelocity(rNorm);
  }

  index.ringCx = ringCx;
  index.ringCy = ringCy;
  index.ringCz = ringCz;
  index.px = pxArr;
  index.py = pyArr;
  index.pz = pzArr;
  index.cx = cxArr;
  index.cy = cyArr;
  index.cz = czArr;
  index.omega = omega;
  index.orientationKey = oKey;
  index.gridKey = '';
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

  const focalPx = viewportHeightPx / (2 * TAN_HALF_FOV_Y);
  const halfW = viewportWidthPx * 0.5;
  const halfH = viewportHeightPx * 0.5;
  const basis = cameraBasis(camera.yaw, camera.pitch);

  const eyeX = nodeOffsetM.x + camera.x;
  const eyeY = nodeOffsetM.y + camera.y;
  const eyeZ = nodeOffsetM.z + camera.z;

  const spinActive = Boolean(recipe && timeS !== 0);
  const wrappedTime = spinActive ? wrapSpinTimeS(timeS) : 0;
  const timeBucket = spinActive ? Math.round(wrappedTime * 20) : 0;
  const oriKey = recipe
    ? `${recipe.orientation.tiltRad},${recipe.orientation.yawRad},${recipe.orientation.rollRad}`
    : 'none';

  const index = getOrBuildPickIndex(galaxy);
  if (spinActive && recipe) {
    ensureRotationKinematics(index, galaxy, recipe);
  }

  const frameGridKey = `${eyeX},${eyeY},${eyeZ},${camera.yaw},${camera.pitch},${viewportWidthPx},${viewportHeightPx},${spinActive ? oriKey : 'static'},${timeBucket}`;

  const cellW = viewportWidthPx / GRID_COLS;
  const cellH = viewportHeightPx / GRID_ROWS;

  if (index.gridKey !== frameGridKey) {
    const cellHead = index.cellHead;
    cellHead.fill(-1);

    const nextStar = index.nextStar;
    const outScreenX = index.screenX;
    const outScreenY = index.screenY;
    const outDist = index.dist;
    const sx = index.x;
    const sy = index.y;
    const sz = index.z;
    const flags = index.flags;

    const fwdX = basis.forward.x;
    const fwdY = basis.forward.y;
    const fwdZ = basis.forward.z;
    const rightX = basis.right.x;
    const rightY = basis.right.y;
    const rightZ = basis.right.z;
    const upX = basis.up.x;
    const upY = basis.up.y;
    const upZ = basis.up.z;

    const minX = -GRID_MARGIN_PX;
    const maxX = viewportWidthPx + GRID_MARGIN_PX;
    const minY = -GRID_MARGIN_PX;
    const maxY = viewportHeightPx + GRID_MARGIN_PX;
    const invCellW = 1 / cellW;
    const invCellH = 1 / cellH;

    const count = index.count;
    if (spinActive && index.omega) {
      const ringCx = index.ringCx!;
      const ringCy = index.ringCy!;
      const ringCz = index.ringCz!;
      const pxArr = index.px!;
      const pyArr = index.py!;
      const pzArr = index.pz!;
      const cxArr = index.cx!;
      const cyArr = index.cy!;
      const czArr = index.cz!;
      const omegaArr = index.omega;

      for (let i = 0; i < count; i += 1) {
        if ((flags[i]! & FLAG_AMBIENT) !== 0) continue;

        let wx = sx[i]!;
        let wy = sy[i]!;
        let wz = sz[i]!;
        const w = omegaArr[i]!;
        if (w !== 0) {
          const angle = w * wrappedTime;
          const c = Math.cos(angle);
          const s = Math.sin(angle);
          wx = ringCx[i]! + pxArr[i]! * c + cxArr[i]! * s;
          wy = ringCy[i]! + pyArr[i]! * c + cyArr[i]! * s;
          wz = ringCz[i]! + pzArr[i]! * c + czArr[i]! * s;
        }

        const dx = wx - eyeX;
        const dy = wy - eyeY;
        const dz = wz - eyeZ;
        const camDot = dx * fwdX + dy * fwdY + dz * fwdZ;
        if (camDot <= 0) continue;

        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < MIN_PICK_DIST_SQ) continue;

        const rightDot = dx * rightX + dy * rightY + dz * rightZ;
        const upDot = dx * upX + dy * upY + dz * upZ;
        const projX = halfW + (rightDot / camDot) * focalPx;
        const projY = halfH - (upDot / camDot) * focalPx;
        if (projX < minX || projX > maxX || projY < minY || projY > maxY) continue;

        outScreenX[i] = projX;
        outScreenY[i] = projY;
        outDist[i] = Math.sqrt(distSq);

        let col = Math.floor(projX * invCellW);
        let row = Math.floor(projY * invCellH);
        if (col < 0) col = 0;
        else if (col >= GRID_COLS) col = GRID_COLS - 1;
        if (row < 0) row = 0;
        else if (row >= GRID_ROWS) row = GRID_ROWS - 1;
        const cellIdx = row * GRID_COLS + col;
        nextStar[i] = cellHead[cellIdx]!;
        cellHead[cellIdx] = i;
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        if ((flags[i]! & FLAG_AMBIENT) !== 0) continue;

        const dx = sx[i]! - eyeX;
        const dy = sy[i]! - eyeY;
        const dz = sz[i]! - eyeZ;
        const camDot = dx * fwdX + dy * fwdY + dz * fwdZ;
        if (camDot <= 0) continue;

        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < MIN_PICK_DIST_SQ) continue;

        const rightDot = dx * rightX + dy * rightY + dz * rightZ;
        const upDot = dx * upX + dy * upY + dz * upZ;
        const projX = halfW + (rightDot / camDot) * focalPx;
        const projY = halfH - (upDot / camDot) * focalPx;
        if (projX < minX || projX > maxX || projY < minY || projY > maxY) continue;

        outScreenX[i] = projX;
        outScreenY[i] = projY;
        outDist[i] = Math.sqrt(distSq);

        let col = Math.floor(projX * invCellW);
        let row = Math.floor(projY * invCellH);
        if (col < 0) col = 0;
        else if (col >= GRID_COLS) col = GRID_COLS - 1;
        if (row < 0) row = 0;
        else if (row >= GRID_ROWS) row = GRID_ROWS - 1;
        const cellIdx = row * GRID_COLS + col;
        nextStar[i] = cellHead[cellIdx]!;
        cellHead[cellIdx] = i;
      }
    }

    index.gridKey = frameGridKey;
  }

  let bestScore = Infinity;
  let bestIdx = -1;
  let bestDist = 0;
  let bestScreenX = 0;
  let bestScreenY = 0;
  let bestIsBody = false;

  const maxSearchR = pickRadiusPx * 1.35;
  let minCol = Math.floor((pointerXPx - maxSearchR) / cellW);
  let maxCol = Math.floor((pointerXPx + maxSearchR) / cellW);
  let minRow = Math.floor((pointerYPx - maxSearchR) / cellH);
  let maxRow = Math.floor((pointerYPx + maxSearchR) / cellH);
  if (minCol < 0) minCol = 0;
  if (maxCol >= GRID_COLS) maxCol = GRID_COLS - 1;
  if (minRow < 0) minRow = 0;
  if (maxRow >= GRID_ROWS) maxRow = GRID_ROWS - 1;

  const cellHead = index.cellHead;
  const nextStar = index.nextStar;
  const cachedX = index.screenX;
  const cachedY = index.screenY;
  const cachedDist = index.dist;
  const brightness = index.brightness;
  const flags = index.flags;
  const invLyM = 1 / LY_M;

  for (let row = minRow; row <= maxRow; row += 1) {
    const rowBase = row * GRID_COLS;
    for (let col = minCol; col <= maxCol; col += 1) {
      let i = cellHead[rowBase + col]!;
      while (i !== -1) {
        const sx = cachedX[i]!;
        const sy = cachedY[i]!;
        const dxPx = sx - pointerXPx;
        const dyPx = sy - pointerYPx;
        const f = flags[i]!;
        const isBody = (f & FLAG_BODY) !== 0;
        const isLandmark = (f & FLAG_LANDMARK) !== 0;
        const effectiveRadiusPx = isBody
          ? pickRadiusPx * 1.35
          : isLandmark
            ? pickRadiusPx * 1.2
            : pickRadiusPx;
        const dPxSq = dxPx * dxPx + dyPx * dyPx;

        if (dPxSq <= effectiveRadiusPx * effectiveRadiusPx) {
          const dPx = Math.sqrt(dPxSq);
          const dist = cachedDist[i]!;
          const angErr = dPx / Math.max(1, effectiveRadiusPx);
          const distLy = Math.max(1e-4, dist * invLyM);
          const distFactor = Math.min(1, Math.log10(distLy + 1) / 5);
          const brightBias = 1 - Math.min(0.28, brightness[i]! * 0.25);
          const specialBias = (f & FLAG_SMBH) !== 0 ? 0.72 : isLandmark ? 0.7 : 1;
          const poiBias = isBody ? 0.62 : 1;
          const score =
            angErr * 0.55 * brightBias * specialBias * poiBias +
            0.52 * distFactor * specialBias * poiBias;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
            bestDist = dist;
            bestScreenX = sx;
            bestScreenY = sy;
            bestIsBody = isBody;
          }
        }
        i = nextStar[i]!;
      }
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

    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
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
