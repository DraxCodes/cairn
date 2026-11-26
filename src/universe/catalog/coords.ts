/**
 * Pure astronomical coordinate transforms: Galactic `(l, b, d)` and J2000 Equatorial
 * `(RA, Dec, d)` into Cairn's rotated Milky Way disc frame and intergalactic root frame.
 */

import { LY_M, type Vec3 } from '../disc';
import { MPC_M, type RootPosition } from '../layout';
import { rotateGalaxyPoint, type GalaxyOrientationAngles } from '../v2/galaxy-motion';
import type { AstroCoord } from './types';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Distance from the Sun to Sagittarius A* (GRAVITY / IAU), light-years. */
export const MILKY_WAY_SUN_GC_LY = 26_670;

/** Default Milky Way recipe orientation (`v2/0.0.0.0`) so catalog transforms stay pure. */
export const DEFAULT_MILKY_WAY_RADIUS_M = 5.0e20;
export const DEFAULT_MILKY_WAY_ORIENTATION: GalaxyOrientationAngles = Object.freeze({
  tiltRad: (-30 * Math.PI) / 180,
  yawRad: 0.35,
  rollRad: 0,
});

/** Local intergalactic cell width in metres (4 Mpc, matching `LOCAL_CELL_SIZE_M`). */
export const CATALOG_LOCAL_CELL_SIZE_M = 4 * MPC_M;

// IAU 1958 / J2000 North Galactic Pole & North Celestial Pole galactic longitude.
const ALPHA_NGP_RAD = 192.85948 * DEG_TO_RAD;
const DELTA_NGP_RAD = 27.12825 * DEG_TO_RAD;
const L_NCP_RAD = 122.93192 * DEG_TO_RAD;

/**
 * Convert ICRS / J2000 equatorial coordinates `(raDeg, decDeg)` into IAU Galactic `(lDeg, bDeg)`.
 */
export function equatorialToGalactic(
  raDeg: number,
  decDeg: number,
): { readonly lDeg: number; readonly bDeg: number } {
  const ra = raDeg * DEG_TO_RAD;
  const dec = decDeg * DEG_TO_RAD;
  const dRa = ra - ALPHA_NGP_RAD;

  const sinB =
    Math.sin(dec) * Math.sin(DELTA_NGP_RAD) +
    Math.cos(dec) * Math.cos(DELTA_NGP_RAD) * Math.cos(dRa);
  const bRad = Math.asin(Math.max(-1, Math.min(1, sinB)));

  const y = Math.cos(dec) * Math.sin(dRa);
  const x =
    Math.sin(dec) * Math.cos(DELTA_NGP_RAD) -
    Math.cos(dec) * Math.sin(DELTA_NGP_RAD) * Math.cos(dRa);
  const lRad = L_NCP_RAD - Math.atan2(y, x);
  const lDeg = (((lRad * RAD_TO_DEG) % 360) + 360) % 360;
  return { lDeg, bDeg: bRad * RAD_TO_DEG };
}

export function astroCoordDistanceM(coord: AstroCoord): number {
  if ('offsetM' in coord) {
    return Math.hypot(coord.offsetM.x, coord.offsetM.y, coord.offsetM.z);
  }
  const src = 'galactic' in coord ? coord.galactic : coord.equatorial;
  if (typeof src.distanceMpc === 'number' && Number.isFinite(src.distanceMpc)) {
    return src.distanceMpc * MPC_M;
  }
  if (typeof src.distanceLy === 'number' && Number.isFinite(src.distanceLy)) {
    return src.distanceLy * LY_M;
  }
  return 0;
}

export function astroCoordToGalactic(
  coord: AstroCoord,
): { readonly lDeg: number; readonly bDeg: number; readonly distanceM: number } | null {
  if ('offsetM' in coord) return null;
  const distanceM = astroCoordDistanceM(coord);
  if ('galactic' in coord) {
    return {
      lDeg: coord.galactic.lDeg,
      bDeg: coord.galactic.bDeg,
      distanceM,
    };
  }
  const { lDeg, bDeg } = equatorialToGalactic(coord.equatorial.raDeg, coord.equatorial.decDeg);
  return { lDeg, bDeg, distanceM };
}

/**
 * Convert heliocentric Galactic `(lDeg, bDeg, distanceM)` into Cairn's unrotated disc-local frame,
 * where Sol sits at `(+0.55 R, 0, 0)` and the Galactic Centre `(l = 0, b = 0)` sits toward `-X`.
 *
 * Right-handed axes in the unrotated disc frame:
 * - `-X`: Galactic Centre (`l = 0°, b = 0°`)
 * - `+Z`: Galactic rotation / Cygnus direction (`l = 90°, b = 0°`)
 * - `+Y`: North Galactic Pole (`b = +90°`)
 */
export function galacticToDiscLocalM(lDeg: number, bDeg: number, distanceM: number): Vec3 {
  const l = lDeg * DEG_TO_RAD;
  const b = bDeg * DEG_TO_RAD;
  const cosB = Math.cos(b);
  return {
    x: -distanceM * cosB * Math.cos(l),
    y: distanceM * Math.sin(b),
    z: distanceM * cosB * Math.sin(l),
  };
}

/**
 * Transform an `AstroCoord` into a Milky-Way-home-relative world offset vector (metres),
 * aligned with `galaxyRecipe('...', V2_HOME_GALAXY_ADDRESS).orientation`.
 */
export function astroCoordToMilkyWayOffsetM(
  coord: AstroCoord,
  orientation: GalaxyOrientationAngles = DEFAULT_MILKY_WAY_ORIENTATION,
): Vec3 {
  if ('offsetM' in coord) return coord.offsetM;
  const gal = astroCoordToGalactic(coord);
  if (!gal) return { x: 0, y: 0, z: 0 };
  const local = galacticToDiscLocalM(gal.lDeg, gal.bDeg, gal.distanceM);
  return rotateGalaxyPoint(local, orientation);
}

/**
 * Transform an intergalactic `AstroCoord` into a root-frame coordinate relative to the Milky Way
 * at `(0, 0, 0)`, preserving true sky directions from Sol.
 */
export function astroCoordToIntergalacticRootM(
  coord: AstroCoord,
  milkyWayOrientation: GalaxyOrientationAngles = DEFAULT_MILKY_WAY_ORIENTATION,
): RootPosition {
  return astroCoordToMilkyWayOffsetM(coord, milkyWayOrientation);
}

/** Pure cell coordinates matching `spatial-grid.ts` (`cellCoordsForPosition`). */
export function catalogCellCoordsForPosition(
  pos: RootPosition,
  cellSizeM: number = CATALOG_LOCAL_CELL_SIZE_M,
): { readonly cx: number; readonly cy: number; readonly cz: number } {
  const cleanZero = (n: number): number => (n === 0 ? 0 : n);
  return {
    cx: cleanZero(Math.floor(pos.x / cellSizeM + 0.5)),
    cy: cleanZero(Math.floor(pos.y / cellSizeM + 0.5)),
    cz: cleanZero(Math.floor(pos.z / cellSizeM + 0.5)),
  };
}

export function formatCellKey(cx: number, cy: number, cz: number): string {
  return `${cx | 0}.${cy | 0}.${cz | 0}`;
}
