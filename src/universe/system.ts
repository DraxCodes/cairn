/**
 * One star system, generated from `(seed, address)` and evaluated at `t`.
 *
 * This is the project's first generated content, so it sets the shape every later layer copies
 * (ADR-0005): **structure** from the address alone, **state** from `t`, both pure, both cached by
 * the caller. Nothing here touches the DOM or the GPU.
 *
 * Orbits are 3D inclined & eccentric Keplerian ellipses evaluated analytically in double precision.
 * In default `'orrery'` mode, radial distances are compressed via `r^0.55` (preserving 3D unit
 * direction) and body radii are exaggerated for legibility; `'true'` mode shows unwarped 1:1
 * orbital geometry.
 */

import { formatAddress, type Address } from '../frame/address';
import { fnv1a32 } from '../lib/hash';
import { createRng } from '../lib/random';
import { keplerPosition, type OrbitalElements, type Vec3 } from './kepler';
import { contentKey } from './levels';

export type { OrbitalElements, Vec3 };

/** Bumped whenever the generator's output would change. Old links must break loudly (ADR-0005). */
export const SYSTEM_VERSION = 3;

/** Astronomical unit, metres (IAU 2012). */
export const AU_M = 1.495_978_707e11;
/** Earth radius, metres. */
export const EARTH_RADIUS_M = 6.371e6;
/** One solar mass: `G·M`, m³/s². */
export const GM_SUN = 1.327_124_400_18e20;
/** One Earth mass: `G·M`, m³/s². */
export const GM_EARTH = 3.986_004_418e14;

export type StarClass = 'O' | 'B' | 'A' | 'F' | 'G' | 'K' | 'M' | 'D' | 'L';
export type StarLuminosityClass = 'Ia' | 'Ib' | 'II' | 'III' | 'IV' | 'V' | 'D' | 'L';
export type StarArchetype =
  | 'main-sequence'
  | 'giant'
  | 'supergiant'
  | 'white-dwarf'
  | 'brown-dwarf'
  | 'pulsar'
  | 'wolf-rayet';

export interface Star {
  readonly class: StarClass;
  readonly radiusM: number;
  readonly temperatureK: number;
  /** Linear RGB in 0..1, pre-multiplied for the shader. */
  readonly color: readonly [number, number, number];
  readonly luminosityClass?: StarLuminosityClass;
  readonly archetype?: StarArchetype;
  readonly spectralType?: string;
  /** Polar flattening ratio (`1.0` = sphere, `< 1.0` = oblate rapid rotator). */
  readonly oblateness?: number;
}

export type PlanetClass = 'rock' | 'super-earth' | 'ice' | 'gas' | 'ocean';
export type MoonClass = 'rock' | 'ice' | 'volcanic' | 'haze';
export type BodySurfaceClass = PlanetClass | MoonClass | 'asteroid';
export type OrbitScaleMode = 'orrery' | 'true';

/**
 * The class as the shader receives it. These numbers are a GPU ABI: changing one changes what
 * every stored instance means, so they are named here rather than written as literals in
 * `renderer.ts`.
 */
export const PLANET_CLASS_ID: Readonly<Record<PlanetClass, number>> = Object.freeze({
  rock: 0,
  'super-earth': 1,
  ice: 2,
  gas: 3,
  ocean: 4,
});

export const BODY_SURFACE_CLASS_ID: Readonly<Record<BodySurfaceClass, number>> = Object.freeze({
  rock: 0,
  'super-earth': 1,
  ice: 2,
  gas: 3,
  ocean: 4,
  volcanic: 5,
  haze: 6,
  asteroid: 7,
});

export interface RingSystem {
  readonly innerRadiusRatio: number;
  readonly outerRadiusRatio: number;
  readonly color: readonly [number, number, number];
  readonly opacity: number;
  readonly seed: number;
  /** 1 = prominent multi-band (Saturn), 0 = subtle outer-giant ringlets. */
  readonly style: 0 | 1;
}

export interface Moon extends OrbitalElements {
  readonly id: string;
  readonly name: string;
  readonly parentId: string;
  readonly class: MoonClass;
  /** Real body radius, metres. */
  readonly radiusM: number;
  readonly spinPeriodS: number;
  readonly tiltRad: number;
  readonly atmosphere: number;
  readonly hue: number;
  readonly surfaceSeed: number;
  /** When true (e.g. Earth's Moon), orbit is referenced to the ecliptic rather than parent equator. */
  readonly eclipticReference?: boolean;
}

export interface Planet extends OrbitalElements {
  /** Stable slug id for URL `?focus=` targeting (e.g. `earth`, `saturn`, `b`). */
  readonly id: string;
  /** Stable order index, 0-based. */
  readonly index: number;
  readonly name: string;
  readonly class: PlanetClass;
  /** Real body radius, metres. */
  readonly radiusM: number;
  /** Mean longitude at `t = 0`, radians (`Ω + ω + M0`). */
  readonly phaseRad: number;
  /** Rotation period about its own axis, seconds. Signed: negative rotates retrograde. */
  readonly spinPeriodS: number;
  /** Axial tilt, radians. */
  readonly tiltRad: number;
  /** 0 = airless, 1 = thick. Drives the limb glow in the shader. */
  readonly atmosphere: number;
  /** Hue in 0..1 for the surface tint. */
  readonly hue: number;
  /** Per-planet noise seed, 0..1. Decorrelates one world's continents from another's clouds. */
  readonly surfaceSeed: number;
  /**
   * Rendered radius as a fraction of the *rendered* orbit radius. This is the orrery
   * exaggeration: a real radius this small would be sub-pixel.
   */
  readonly sizeFraction: number;
  readonly rings?: RingSystem | null;
  readonly moons: readonly Moon[];
}

export interface DwarfPlanet extends OrbitalElements {
  readonly id: string;
  readonly index: number;
  readonly name: string;
  readonly class: PlanetClass;
  readonly radiusM: number;
  readonly phaseRad: number;
  readonly spinPeriodS: number;
  readonly tiltRad: number;
  readonly atmosphere: number;
  readonly hue: number;
  readonly surfaceSeed: number;
  readonly sizeFraction: number;
  readonly rings?: RingSystem | null;
  readonly moons: readonly Moon[];
}

export interface Comet extends OrbitalElements {
  readonly id: string;
  readonly name: string;
  readonly radiusM: number;
  readonly tailTint: readonly [number, number, number];
  readonly dustTint: readonly [number, number, number];
}

export interface MinorBodyBelt {
  readonly id: string;
  readonly name: string;
  readonly kind: 'asteroid' | 'kuiper' | 'trojan';
  readonly innerAu: number;
  readonly outerAu: number;
  readonly maxInclinationRad: number;
  readonly count: number;
  readonly color: readonly [number, number, number];
  readonly seed: number;
  /** Host planet index for Trojan swarms (e.g. Jupiter = 4). */
  readonly hostPlanetIndex?: number;
}

export interface BinaryCompanion {
  readonly id: string;
  readonly name: string;
  readonly star: Star;
  readonly separationAu: number;
  readonly orbitalPeriodS: number;
  readonly phaseRad: number;
  readonly inclinationRad: number;
  /** Companion mass share `M2 / (M1 + M2)` in `[0.05, 0.50]` driving barycentric wobble. */
  readonly massFraction: number;
  /** True for close Roche-lobe mass-transferring binaries with a glowing plasma bridge. */
  readonly tidalBridge?: boolean;
}

export interface StarSystem {
  readonly version: number;
  readonly star: Star;
  readonly companion?: BinaryCompanion;
  readonly planets: readonly Planet[];
  readonly dwarfPlanets?: readonly DwarfPlanet[];
  readonly comets?: readonly Comet[];
  readonly belts?: readonly MinorBodyBelt[];
}

/** `T = 2π√(a³/GM)`, Kepler's third law for a primary of gravitational parameter `gm` (default Sun). */
export function orbitalPeriodSeconds(semiMajorAxisM: number, gm = GM_SUN): number {
  if (semiMajorAxisM <= 0) throw new Error('semi-major axis must be positive');
  return 2 * Math.PI * Math.sqrt((semiMajorAxisM * semiMajorAxisM * semiMajorAxisM) / gm);
}

/** Rough `G·M` estimate for procedural planets so procedural moon periods scale physically. */
export function estimatePlanetGm(planetClass: PlanetClass, radiusM: number): number {
  const densityKgM3 =
    planetClass === 'gas'
      ? 1100
      : planetClass === 'ice'
        ? 1600
        : planetClass === 'ocean'
          ? 4200
          : 5200;
  const earthDensity = 5514;
  const massRatio = (densityKgM3 / earthDensity) * (radiusM / EARTH_RADIUS_M) ** 3;
  return Math.max(0.01, massRatio) * GM_EARTH;
}

/**
 * Build a minimal circular coplanar `Planet` record from legacy/catalog specs while populating
 * the full 3D Keplerian fields (`id`, `moons`, orbital elements).
 */
export function buildCatalogPlanet(spec: {
  readonly index: number;
  readonly name: string;
  readonly class: PlanetClass;
  readonly semiMajorAxisM: number;
  readonly radiusM: number;
  readonly phaseRad: number;
  readonly spinPeriodS: number;
  readonly tiltRad: number;
  readonly atmosphere: number;
  readonly hue: number;
  readonly surfaceSeed: number;
}): Planet {
  const slug =
    spec.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || `planet-${spec.index}`;
  return {
    id: slug,
    index: spec.index,
    name: spec.name,
    class: spec.class,
    semiMajorAxisM: spec.semiMajorAxisM,
    radiusM: spec.radiusM,
    eccentricity: 0,
    inclinationRad: 0,
    ascendingNodeRad: 0,
    argPeriapsisRad: 0,
    meanAnomalyAtEpochRad: spec.phaseRad,
    phaseRad: spec.phaseRad,
    orbitalPeriodS: orbitalPeriodSeconds(spec.semiMajorAxisM),
    spinPeriodS: spec.spinPeriodS,
    tiltRad: spec.tiltRad,
    atmosphere: spec.atmosphere,
    hue: spec.hue,
    surfaceSeed: spec.surfaceSeed,
    sizeFraction: SIZE_FRACTION[spec.class],
    rings: null,
    moons: [],
  };
}

const V2_PLANET_NAMES = [
  'Aurelia', 'Kaelis', 'Vespera', 'Thalara', 'Oren', 'Calyx', 'Boreon', 'Halcyon',
  'Lyris', 'Solara', 'Nyxia', 'Pelagos', 'Sylva', 'Vaelor', 'Kestrel', 'Soren',
  'Althea', 'Valen', 'Zephria', 'Caelum', 'Ionia', 'Theia', 'Orphea', 'Delphis',
  'Vireo', 'Taren', 'Ephyra', 'Nyssa', 'Maris', 'Coris', 'Astraea', 'Veridia',
] as const;

const V2_DWARF_NAMES = [
  'Kora', 'Tarn', 'Pyre', 'Onyx', 'Sable', 'Glint', 'Skarn', 'Cairn',
  'Brine', 'Rime', 'Shard', 'Flint', 'Umber', 'Brim', 'Marrow', 'Vesper',
] as const;

const V2_MOON_NAMES = [
  'Ixia', 'Luma', 'Nox', 'Pael', 'Sora', 'Tavi', 'Vey', 'Zia',
  'Ryn', 'Ona', 'Kiri', 'Fenn', 'Lira', 'Eri', 'Jyn', 'Bram',
  'Hala', 'Tula', 'Olin', 'Kael', 'Cora', 'Mire', 'Orin', 'Nia',
] as const;

const V2_COMET_SURNAMES = [
  'Kestrel', 'Vael', 'Soren', 'Halcyon', 'Boreal', 'Thalen', 'Kova', 'Dris',
  'Maris', 'Cairn', 'Aurelia', 'Zeph',
] as const;

function nextV2Name(
  rng: ReturnType<typeof createRng>,
  pool: readonly string[],
  used: Set<string>,
  fallbackPrefix: string,
): string {
  const start = rng.int(0, pool.length - 1);
  for (let i = 0; i < pool.length; i += 1) {
    const cand = pool[(start + i) % pool.length]!;
    if (!used.has(cand)) {
      used.add(cand);
      return cand;
    }
  }
  let suffix = 1;
  while (used.has(`${fallbackPrefix}-${suffix}`)) suffix += 1;
  const fallback = `${fallbackPrefix}-${suffix}`;
  used.add(fallback);
  return fallback;
}

/**
 * Structure: everything that does not depend on `t`. Same `(seed, address)` always produces the
 * same system, on any machine, in any order of evaluation.
 */
export function generateSystem(seed: string, address: Address): StarSystem {
  // The sector rung is transparent to content (ADR-0023).
  const key = contentKey(seed, address, 'system', SYSTEM_VERSION);
  const rng = createRng(fnv1a32(key));
  const useV2Names = address.version === 2;
  const nameRng = useV2Names
    ? createRng(fnv1a32(`${seed}|${formatAddress(address)}|body-names|v2`))
    : null;
  const usedNames = new Set<string>();

  const starClass = rng.pick<StarClass>(['M', 'M', 'M', 'M', 'K', 'K', 'K', 'G', 'G', 'F', 'A']);
  let star = starProfile(starClass);
  let pendingCompanionSpec: {
    readonly compStar: Star;
    readonly separationAu: number;
    readonly phaseRad: number;
    readonly inclinationRad: number;
    readonly massFraction: number;
    readonly tidalBridge: boolean;
  } | null = null;
  if (useV2Names) {
    const starVarRng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|star-var|v2`));
    const roll = starVarRng.next();
    if (roll < 0.03) {
      star = starProfile('O');
    } else if (roll < 0.08) {
      star = starProfile('B');
    } else if (roll < 0.14) {
      star = starProfile(starVarRng.pick(['K', 'M', 'G']), 'giant');
    } else if (roll < 0.175) {
      star = starProfile(starVarRng.pick(['M', 'B', 'K', 'O']), 'supergiant');
    } else if (roll < 0.21) {
      star = starProfile('D', 'white-dwarf');
    } else if (roll < 0.24) {
      star = starProfile('L', 'brown-dwarf');
    }

    if (star.class === 'O' && starVarRng.next() < 0.14) {
      star = starProfile('O', 'wolf-rayet');
    } else if (star.class === 'D' && starVarRng.next() < 0.10) {
      star = starProfile('D', 'pulsar');
    } else if (starVarRng.next() < 0.015) {
      star = starProfile('D', 'pulsar');
    } else if (starVarRng.next() < 0.014) {
      star = starProfile('O', 'wolf-rayet');
    }

    if (starVarRng.next() < 0.18) {
      const compRoll = starVarRng.next();
      const compStar =
        compRoll < 0.16
          ? starProfile('D', 'white-dwarf')
          : compRoll < 0.36
            ? starProfile('K')
            : compRoll < 0.68
              ? starProfile('M')
              : compRoll < 0.85
                ? starProfile('G')
                : starProfile('L', 'brown-dwarf');
      const separationAu = starVarRng.range(0.18, 0.85);
      const tidalBridge =
        compStar.archetype !== 'brown-dwarf' &&
        star.archetype !== 'pulsar' &&
        starVarRng.next() < 0.34;
      pendingCompanionSpec = {
        compStar,
        separationAu,
        phaseRad: starVarRng.range(0, Math.PI * 2),
        inclinationRad: starVarRng.range(0.08, 0.42),
        massFraction: starVarRng.range(0.22, 0.48),
        tidalBridge,
      };
    }
  }

  // Spacing is generated as a geometric progression so gaps never collide, then sorted.
  const count = rng.int(3, 9);
  const semiMajorAxisM: number[] = [];
  let axis = rng.range(0.18, 0.55) * AU_M;
  for (let index = 0; index < count; index += 1) {
    semiMajorAxisM.push(axis);
    axis *= rng.range(1.38, 2.08);
  }

  const DEG = Math.PI / 180;
  const planets: Planet[] = semiMajorAxisM.map((semiMajor, index) => {
    const fraction = count === 1 ? 0 : index / (count - 1);
    const planetClass = pickClass(rng, fraction, semiMajor);
    const radiusM = planetRadius(rng, planetClass);
    const id = String.fromCharCode(98 + index); // b, c, d, ...
    const eccentricity =
      planetClass === 'rock' ? rng.range(0.008, 0.14) : rng.range(0.004, 0.075);
    const inclinationRad = rng.range(0.35, 6.2) * DEG;
    const ascendingNodeRad = rng.range(0, Math.PI * 2);
    const argPeriapsisRad = rng.range(0, Math.PI * 2);
    const meanAnomalyAtEpochRad = rng.range(0, Math.PI * 2);
    const phaseRad = (ascendingNodeRad + argPeriapsisRad + meanAnomalyAtEpochRad) % (Math.PI * 2);

    const hasRings =
      (planetClass === 'gas' && rng.chance(0.38)) || (planetClass === 'ice' && rng.chance(0.25));
    const rings: RingSystem | null = hasRings
      ? {
          innerRadiusRatio: rng.range(1.26, 1.48),
          outerRadiusRatio: rng.range(1.92, 2.45),
          color:
            planetClass === 'gas'
              ? [rng.range(0.72, 0.88), rng.range(0.66, 0.80), rng.range(0.56, 0.68)]
              : [rng.range(0.55, 0.72), rng.range(0.68, 0.82), rng.range(0.78, 0.90)],
          opacity: planetClass === 'gas' ? rng.range(0.45, 0.85) : rng.range(0.2, 0.45),
          seed: rng.next(),
          style: planetClass === 'gas' && rng.chance(0.65) ? 1 : 0,
        }
      : null;

    const moons = generateProceduralMoons(rng, id, planetClass, radiusM, rings, nameRng, usedNames);
    const name = nameRng ? nextV2Name(nameRng, V2_PLANET_NAMES, usedNames, 'World') : id;

    return {
      id,
      index,
      name,
      class: planetClass,
      semiMajorAxisM: semiMajor,
      radiusM,
      eccentricity,
      inclinationRad,
      ascendingNodeRad,
      argPeriapsisRad,
      meanAnomalyAtEpochRad,
      phaseRad,
      orbitalPeriodS: orbitalPeriodSeconds(semiMajor),
      spinPeriodS: rng.range(6 * 3600, 72 * 3600) * (rng.chance(0.12) ? -1 : 1),
      tiltRad: rng.range(0.02, 0.55),
      atmosphere: atmosphereFor(rng, planetClass),
      hue: rng.next(),
      surfaceSeed: rng.next(),
      sizeFraction: SIZE_FRACTION[planetClass],
      rings,
      moons,
    };
  });

  // Procedural belts: look for a wide inter-planet gap for an inner belt, plus an outer Kuiper belt.
  const belts: MinorBodyBelt[] = [];
  let asteroidGapIndex = -1;
  let bestGapRatio = 1.65;
  for (let i = 1; i < planets.length; i += 1) {
    const ratio = planets[i]!.semiMajorAxisM / planets[i - 1]!.semiMajorAxisM;
    if (ratio > bestGapRatio) {
      bestGapRatio = ratio;
      asteroidGapIndex = i;
    }
  }
  if (asteroidGapIndex > 0) {
    const innerAu = (planets[asteroidGapIndex - 1]!.semiMajorAxisM / AU_M) * 1.18;
    const outerAu = (planets[asteroidGapIndex]!.semiMajorAxisM / AU_M) * 0.85;
    if (outerAu > innerAu * 1.15) {
      belts.push({
        id: 'procedural-asteroid-belt',
        name: 'Inner Debris Belt',
        kind: 'asteroid',
        innerAu,
        outerAu,
        maxInclinationRad: 12 * DEG,
        count: 650,
        color: [0.64, 0.58, 0.52],
        seed: rng.next(),
      });
    }
  }

  const outermost = planets[planets.length - 1]!;
  const outermostAu = outermost.semiMajorAxisM / AU_M;
  belts.push({
    id: 'procedural-outer-belt',
    name: 'Outer Ice Belt',
    kind: 'kuiper',
    innerAu: outermostAu * 1.08,
    outerAu: outermostAu * 1.68,
    maxInclinationRad: 20 * DEG,
    count: 850,
    color: [0.56, 0.66, 0.78],
    seed: rng.next(),
  });

  const dwarfCount = rng.int(1, 2);
  const dwarfPlanets: DwarfPlanet[] = [];
  for (let d = 0; d < dwarfCount; d += 1) {
    const semiMajor = outermost.semiMajorAxisM * rng.range(1.18 + d * 0.25, 1.55 + d * 0.45);
    const dClass: PlanetClass = rng.chance(0.25) ? 'rock' : 'ice';
    const dAxisM = semiMajor;
    const dRadiusM = rng.range(0.08, 0.2) * EARTH_RADIUS_M;
    const asc = rng.range(0, Math.PI * 2);
    const argP = rng.range(0, Math.PI * 2);
    const m0 = rng.range(0, Math.PI * 2);
    dwarfPlanets.push({
      id: `dwarf-${d + 1}`,
      index: d,
      name: nameRng
        ? nextV2Name(nameRng, V2_DWARF_NAMES, usedNames, 'Dwarf')
        : `${String.fromCharCode(98 + count + d)}-dwarf`,
      class: dClass,
      semiMajorAxisM: dAxisM,
      radiusM: dRadiusM,
      eccentricity: rng.range(0.12, 0.36),
      inclinationRad: rng.range(11, 36) * DEG,
      ascendingNodeRad: asc,
      argPeriapsisRad: argP,
      meanAnomalyAtEpochRad: m0,
      phaseRad: (asc + argP + m0) % (Math.PI * 2),
      orbitalPeriodS: orbitalPeriodSeconds(dAxisM),
      spinPeriodS: rng.range(5 * 3600, 48 * 3600),
      tiltRad: rng.range(0.1, 1.2),
      atmosphere: 0.04,
      hue: rng.next(),
      surfaceSeed: rng.next(),
      sizeFraction: 0.0038,
      rings: null,
      moons: [],
    });
  }

  const cometAxisM = outermost.semiMajorAxisM * rng.range(0.55, 1.4);
  const cometName = nameRng
    ? nameRng.chance(0.55)
      ? `${nameRng.int(2, 99)}P/${nameRng.pick(V2_COMET_SURNAMES)}`
      : `C/${nameRng.pick(V2_COMET_SURNAMES)}`
    : 'C/1';
  const comets: Comet[] = [
    {
      id: 'comet-1',
      name: cometName,
      semiMajorAxisM: cometAxisM,
      eccentricity: rng.range(0.72, 0.93),
      inclinationRad: rng.range(24, 148) * DEG,
      ascendingNodeRad: rng.range(0, Math.PI * 2),
      argPeriapsisRad: rng.range(0, Math.PI * 2),
      meanAnomalyAtEpochRad: rng.range(0.05, 1.2),
      orbitalPeriodS: orbitalPeriodSeconds(cometAxisM),
      radiusM: 8_000,
      tailTint: [0.48, 0.74, 1.0],
      dustTint: [0.95, 0.86, 0.70],
    },
  ];

  const companion: BinaryCompanion | undefined = pendingCompanionSpec
    ? {
        id: 'companion',
        name: nameRng
          ? `${nextV2Name(nameRng, V2_MOON_NAMES, usedNames, 'Companion')} B`
          : 'Companion B',
        star: pendingCompanionSpec.compStar,
        separationAu: pendingCompanionSpec.separationAu,
        orbitalPeriodS: orbitalPeriodSeconds(pendingCompanionSpec.separationAu * AU_M),
        phaseRad: pendingCompanionSpec.phaseRad,
        inclinationRad: pendingCompanionSpec.inclinationRad,
        massFraction: pendingCompanionSpec.massFraction,
        tidalBridge: pendingCompanionSpec.tidalBridge,
      }
    : undefined;

  return companion
    ? { version: SYSTEM_VERSION, star, companion, planets, dwarfPlanets, comets, belts }
    : { version: SYSTEM_VERSION, star, planets, dwarfPlanets, comets, belts };
}

function generateProceduralMoons(
  rng: ReturnType<typeof createRng>,
  parentId: string,
  planetClass: PlanetClass,
  planetRadiusM: number,
  rings: RingSystem | null,
  nameRng: ReturnType<typeof createRng> | null = null,
  usedNames?: Set<string>,
): Moon[] {
  const moonCount =
    planetClass === 'gas'
      ? rng.int(2, 5)
      : planetClass === 'ice'
        ? rng.int(1, 3)
        : planetClass === 'ocean' || planetClass === 'super-earth'
          ? rng.int(0, 2)
          : rng.chance(0.35)
            ? 1
            : 0;
  if (moonCount === 0) return [];

  const gm = estimatePlanetGm(planetClass, planetRadiusM);
  const startFactor = rings ? rings.outerRadiusRatio + 0.8 : 2.6;
  let orbitM = planetRadiusM * rng.range(startFactor, startFactor + 1.4);
  const moons: Moon[] = [];
  const DEG = Math.PI / 180;

  for (let i = 0; i < moonCount; i += 1) {
    const mClass: MoonClass =
      planetClass === 'gas'
        ? rng.pick<MoonClass>(['rock', 'ice', 'volcanic', 'haze'])
        : planetClass === 'ice'
          ? rng.pick<MoonClass>(['ice', 'rock'])
          : 'rock';
    const radiusM = planetRadiusM * rng.range(0.035, 0.14);
    const incDeg = rng.chance(0.15) ? rng.range(135, 168) : rng.range(0.2, 7.5);
    const moonName =
      nameRng && usedNames
        ? nextV2Name(nameRng, V2_MOON_NAMES, usedNames, `${parentId}-moon`)
        : `${parentId}-${i + 1}`;
    moons.push({
      id: `${parentId}-${i + 1}`,
      name: moonName,
      parentId,
      class: mClass,
      semiMajorAxisM: orbitM,
      radiusM,
      eccentricity: rng.range(0.001, 0.045),
      inclinationRad: incDeg * DEG,
      ascendingNodeRad: rng.range(0, Math.PI * 2),
      argPeriapsisRad: rng.range(0, Math.PI * 2),
      meanAnomalyAtEpochRad: rng.range(0, Math.PI * 2),
      orbitalPeriodS: orbitalPeriodSeconds(orbitM, gm),
      spinPeriodS: orbitalPeriodSeconds(orbitM, gm),
      tiltRad: rng.range(0, 0.15),
      atmosphere: mClass === 'haze' ? 0.72 : 0,
      hue: rng.next(),
      surfaceSeed: rng.next(),
    });
    orbitM *= rng.range(1.5, 2.2);
  }
  return moons;
}

/**
 * State: where a body is at `t` in real 3D metres (closed-form Keplerian ellipse).
 */
export function planetPosition(planet: OrbitalElements, tSeconds: number): Vec3 {
  return keplerPosition(planet, tSeconds);
}

/** Orrery radial compression exponent (`r^0.46`) expanding inner-to-mid orbits around an enlarged star. */
export const ORRERY_ORBIT_EXPONENT = 0.46;

/**
 * Map a real distance in metres to system display units (`1 unit = outermost major planet`).
 * `'orrery'` applies `r^0.46` compression so inner planets remain legible around the star;
 * `'true'` returns linear unwarped proportions.
 */
export function mapOrbitRadiusUnits(
  realDistanceM: number,
  scaleM: number,
  mode: OrbitScaleMode = 'orrery',
): number {
  if (!(scaleM > 0) || !(realDistanceM > 0)) return 0;
  const ratio = realDistanceM / scaleM;
  return mode === 'true' ? ratio : ratio ** ORRERY_ORBIT_EXPONENT;
}

/**
 * The orrery's radial scale for a planet's semi-major axis (`a^0.55` in `'orrery'` mode,
 * `a / outermost.a` in `'true'` mode).
 */
export function displayOrbitRadius(
  planet: Pick<OrbitalElements, 'semiMajorAxisM'>,
  system: StarSystem,
  mode: OrbitScaleMode = 'orrery',
): number {
  const outermost = system.planets[system.planets.length - 1];
  if (!outermost) return 0;
  return mapOrbitRadiusUnits(planet.semiMajorAxisM, outermost.semiMajorAxisM, mode);
}

/**
 * Nearest neighbour gap (in display units) for `planet` under the given `mode`.
 */
export function nearestPlanetGapUnits(
  planet: Planet,
  system: StarSystem,
  mode: OrbitScaleMode = 'orrery',
): number {
  const orbit = displayOrbitRadius(planet, system, mode);
  let nearestGap = Infinity;
  for (const other of system.planets) {
    if (other.index === planet.index) continue;
    nearestGap = Math.min(nearestGap, Math.abs(displayOrbitRadius(other, system, mode) - orbit));
  }
  return nearestGap;
}

/**
 * Rendered radius in the same normalised units as `displayOrbitRadius`.
 *
 * Clamped against the gap to the nearest neighbour so adjacent worlds never overlap in the
 * compressed orrery overview (or inside inner orbits in `'true'` mode).
 */
export function displayBodyRadius(
  planet: Planet,
  system: StarSystem,
  mode: OrbitScaleMode = 'orrery',
): number {
  const nearestGap = nearestPlanetGapUnits(planet, system, mode);
  if (!Number.isFinite(nearestGap)) return planet.sizeFraction;
  const maxByOrbit =
    mode === 'true'
      ? displayOrbitRadius(planet, system, 'true') * 0.32
      : Infinity;
  return Math.min(planet.sizeFraction, nearestGap * 0.38, maxByOrbit);
}

/**
 * Where any heliocentric body (`Planet`, `DwarfPlanet`, `Comet`) is drawn at `t`, in metres.
 * Preserves exact 3D direction from `keplerPosition` while applying the active radial compression
 * (`'orrery'` or `'true'`).
 */
export function bodyDisplayPosition(
  elements: OrbitalElements,
  system: StarSystem,
  tSeconds: number,
  mode: OrbitScaleMode = 'orrery',
): Vec3 {
  const outermost = system.planets[system.planets.length - 1];
  if (!outermost) return { x: 0, y: 0, z: 0 };
  const real = keplerPosition(elements, tSeconds);
  if (mode === 'true') return real;
  const r = Math.hypot(real.x, real.y, real.z);
  if (r <= 0) return { x: 0, y: 0, z: 0 };
  const dispUnits = mapOrbitRadiusUnits(r, outermost.semiMajorAxisM, 'orrery');
  const factor = (dispUnits * outermost.semiMajorAxisM) / r;
  return {
    x: real.x * factor,
    y: real.y * factor,
    z: real.z * factor,
  };
}

/**
 * Where a planet is drawn at `t`, in metres on the active display orbit.
 */
export function displayPosition(
  planet: Planet,
  system: StarSystem,
  tSeconds: number,
  mode: OrbitScaleMode = 'orrery',
): Vec3 {
  return bodyDisplayPosition(planet, system, tSeconds, mode);
}

/** How many times larger than reality the body is drawn. This is the number the HUD prints. */
export function exaggerationFactor(planet: Planet, system: StarSystem): number {
  const outermost = system.planets[system.planets.length - 1];
  if (!outermost || outermost.semiMajorAxisM === 0) return 0;
  const metresPerUnit = outermost.semiMajorAxisM;
  const drawnM = displayBodyRadius(planet, system) * metresPerUnit;
  return planet.radiusM > 0 ? drawnM / planet.radiusM : 0;
}

/**
 * One line for the HUD, naming what the picture exaggerates.
 */
export function describeSystem(system: StarSystem): string {
  const count = system.planets.length;
  const typeLabel = system.star.spectralType ?? `${system.star.class}-type`;
  if (count === 0) return `${typeLabel} · 0 planets`;
  const factors = system.planets.map((planet) => exaggerationFactor(planet, system));
  const low = Math.round(Math.min(...factors));
  const high = Math.round(Math.max(...factors));
  const body = low === high ? `${low}` : `${low}–${high}`;
  return `${typeLabel} · ${count} ${count === 1 ? 'planet' : 'planets'} · ×${body} real`;
}

/**
 * Rendered radius as a fraction of the frame, by class.
 * Kept strictly below `STAR_CORE_RADIUS` so no planet ever out-scales its host star.
 */
export const SIZE_FRACTION: Readonly<Record<PlanetClass, number>> = Object.freeze({
  rock: 0.0055,
  'super-earth': 0.0085,
  ocean: 0.0068,
  ice: 0.0135,
  gas: 0.020,
});

function pickClass(
  rng: ReturnType<typeof createRng>,
  fraction: number,
  semiMajorAxisM: number,
): PlanetClass {
  const axisAU = semiMajorAxisM / AU_M;
  if (axisAU > 0.7 && axisAU < 1.9 && rng.chance(0.55)) return 'ocean';

  if (fraction < 0.34) {
    const roll = rng.next();
    if (roll < 0.7) return 'rock';
    if (roll < 0.93) return 'super-earth';
    return 'ice';
  }
  if (fraction < 0.7) {
    const roll = rng.next();
    if (roll < 0.3) return 'super-earth';
    if (roll < 0.7) return 'ice';
    return 'gas';
  }
  const roll = rng.next();
  return roll < 0.75 ? 'gas' : 'ice';
}

function planetRadius(rng: ReturnType<typeof createRng>, planetClass: PlanetClass): number {
  switch (planetClass) {
    case 'rock':
      return rng.range(0.28, 1.35) * EARTH_RADIUS_M;
    case 'ocean':
      return rng.range(0.85, 1.6) * EARTH_RADIUS_M;
    case 'super-earth':
      return rng.range(1.35, 2.6) * EARTH_RADIUS_M;
    case 'ice':
      return rng.range(2.5, 6.0) * EARTH_RADIUS_M;
    case 'gas':
      return rng.range(6.0, 12.0) * EARTH_RADIUS_M;
  }
}

function atmosphereFor(rng: ReturnType<typeof createRng>, planetClass: PlanetClass): number {
  switch (planetClass) {
    case 'rock':
      return rng.chance(0.45) ? rng.range(0.05, 0.3) : 0;
    case 'ocean':
      return rng.range(0.55, 0.9);
    case 'super-earth':
      return rng.range(0.2, 0.6);
    case 'ice':
      return rng.range(0.4, 0.85);
    case 'gas':
      return rng.range(0.8, 1);
  }
}

const R_SUN_M = 6.957e8;

/**
 * The star's presentation for a spectral class and stellar evolutionary archetype.
 */
export function starProfile(starClass: StarClass, archetype: StarArchetype = 'main-sequence'): Star {
  const resolveBase = (): Star => {
    switch (starClass) {
      case 'O':
        return {
          class: 'O',
          radiusM: 9.5 * R_SUN_M,
          temperatureK: 32_000,
          color: [0.64, 0.80, 1.0],
          luminosityClass: 'V',
          archetype: 'main-sequence',
        };
      case 'B':
        return {
          class: 'B',
          radiusM: 4.2 * R_SUN_M,
          temperatureK: 14_500,
          color: [0.74, 0.87, 1.0],
          luminosityClass: 'V',
          archetype: 'main-sequence',
        };
      case 'A':
        return {
          class: 'A',
          radiusM: 1.8 * R_SUN_M,
          temperatureK: 8_800,
          color: [0.88, 0.93, 1.0],
          luminosityClass: 'V',
          archetype: 'main-sequence',
        };
      case 'F':
        return {
          class: 'F',
          radiusM: 1.3 * R_SUN_M,
          temperatureK: 6_800,
          color: [1.0, 0.99, 0.95],
          luminosityClass: 'V',
          archetype: 'main-sequence',
        };
      case 'G':
        return {
          class: 'G',
          radiusM: 1.0 * R_SUN_M,
          temperatureK: 5_800,
          color: [1.0, 0.96, 0.86],
          luminosityClass: 'V',
          archetype: 'main-sequence',
        };
      case 'K':
        return {
          class: 'K',
          radiusM: 0.8 * R_SUN_M,
          temperatureK: 4_600,
          color: [1.0, 0.78, 0.52],
          luminosityClass: 'V',
          archetype: 'main-sequence',
        };
      case 'M':
        return {
          class: 'M',
          radiusM: 0.35 * R_SUN_M,
          temperatureK: 3_200,
          color: [1.0, 0.55, 0.32],
          luminosityClass: 'V',
          archetype: 'main-sequence',
        };
      case 'D':
        return {
          class: 'D',
          radiusM: 0.012 * R_SUN_M,
          temperatureK: 18_000,
          color: [0.82, 0.92, 1.0],
          luminosityClass: 'D',
          archetype: 'white-dwarf',
        };
      case 'L':
        return {
          class: 'L',
          radiusM: 0.10 * R_SUN_M,
          temperatureK: 1_950,
          color: [0.88, 0.32, 0.18],
          luminosityClass: 'L',
          archetype: 'brown-dwarf',
        };
    }
  };

  const base = resolveBase();
  if (archetype === 'pulsar') {
    return {
      class: 'D',
      radiusM: 12_000,
      temperatureK: 85_000,
      color: [0.64, 0.88, 1.0],
      luminosityClass: 'D',
      archetype: 'pulsar',
      spectralType: 'PSR',
    };
  }
  if (archetype === 'wolf-rayet') {
    return {
      class: 'O',
      radiusM: 4.5 * R_SUN_M,
      temperatureK: 48_000,
      color: [0.62, 0.84, 1.0],
      luminosityClass: 'Ia',
      archetype: 'wolf-rayet',
      spectralType: 'WN4',
    };
  }
  if (archetype === 'white-dwarf' && starClass !== 'D') {
    return {
      ...base,
      class: 'D',
      radiusM: 0.012 * R_SUN_M,
      temperatureK: 18_000,
      color: [0.82, 0.92, 1.0],
      luminosityClass: 'D',
      archetype: 'white-dwarf',
    };
  }
  if (archetype === 'brown-dwarf' && starClass !== 'L') {
    return {
      ...base,
      class: 'L',
      radiusM: 0.10 * R_SUN_M,
      temperatureK: 1_950,
      color: [0.88, 0.32, 0.18],
      luminosityClass: 'L',
      archetype: 'brown-dwarf',
    };
  }
  if (archetype === 'giant') {
    const giantRadius =
      starClass === 'M' || starClass === 'K' ? 24 * R_SUN_M : 12 * R_SUN_M;
    return {
      ...base,
      radiusM: giantRadius,
      temperatureK: starClass === 'K' ? 4_300 : base.temperatureK,
      luminosityClass: 'III',
      archetype: 'giant',
    };
  }
  if (archetype === 'supergiant') {
    const superRadius =
      starClass === 'M' || starClass === 'K' ? 650 * R_SUN_M : 75 * R_SUN_M;
    return {
      ...base,
      radiusM: superRadius,
      luminosityClass: 'Ia',
      archetype: 'supergiant',
    };
  }
  return base;
}

const CATALOG_STAR_OVERRIDES: Readonly<Record<string, Partial<Star>>> = Object.freeze({
  betelgeuse: {
    class: 'M',
    archetype: 'supergiant',
    luminosityClass: 'Ia',
    spectralType: 'M1-M2Ia',
    temperatureK: 3_500,
    radiusM: 764 * R_SUN_M,
    color: [1.0, 0.54, 0.30],
  },
  rigel: {
    class: 'B',
    archetype: 'supergiant',
    luminosityClass: 'Ia',
    spectralType: 'B8Ia',
    temperatureK: 12_100,
    radiusM: 79 * R_SUN_M,
    color: [0.76, 0.88, 1.0],
  },
  arcturus: {
    class: 'K',
    archetype: 'giant',
    luminosityClass: 'III',
    spectralType: 'K1.5III',
    temperatureK: 4_290,
    radiusM: 25.4 * R_SUN_M,
    color: [1.0, 0.72, 0.44],
  },
  altair: {
    class: 'A',
    archetype: 'main-sequence',
    luminosityClass: 'V',
    spectralType: 'A7V',
    temperatureK: 7_550,
    radiusM: 1.8 * R_SUN_M,
    oblateness: 0.82,
  },
  vega: {
    class: 'A',
    archetype: 'main-sequence',
    luminosityClass: 'V',
    spectralType: 'A0Va',
    temperatureK: 9_600,
    radiusM: 2.36 * R_SUN_M,
    oblateness: 0.86,
  },
  sirius: {
    class: 'A',
    archetype: 'main-sequence',
    luminosityClass: 'V',
    spectralType: 'A1V',
    temperatureK: 9_940,
    radiusM: 1.71 * R_SUN_M,
  },
  'proxima-centauri': {
    class: 'M',
    archetype: 'main-sequence',
    luminosityClass: 'V',
    spectralType: 'M5.5Ve',
    temperatureK: 3_042,
    radiusM: 0.154 * R_SUN_M,
  },
  'trappist-1': {
    class: 'M',
    archetype: 'main-sequence',
    luminosityClass: 'V',
    spectralType: 'M8V',
    temperatureK: 2_566,
    radiusM: 0.119 * R_SUN_M,
  },
});

export const CATALOG_BINARY_COMPANIONS: Readonly<Record<string, BinaryCompanion>> = Object.freeze({
  'alpha-centauri': {
    id: 'companion',
    name: 'Alpha Centauri B',
    star: {
      class: 'K',
      radiusM: 0.863 * R_SUN_M,
      temperatureK: 5_260,
      color: [1.0, 0.84, 0.62],
      luminosityClass: 'V',
      archetype: 'main-sequence',
      spectralType: 'K1V',
    },
    separationAu: 0.42,
    orbitalPeriodS: 79.9 * 365.25 * 86400,
    phaseRad: 0.45,
    inclinationRad: 0.18,
    massFraction: 0.45,
  },
  sirius: {
    id: 'companion',
    name: 'Sirius B',
    star: {
      class: 'D',
      radiusM: 0.0084 * R_SUN_M,
      temperatureK: 25_200,
      color: [0.80, 0.90, 1.0],
      luminosityClass: 'D',
      archetype: 'white-dwarf',
      spectralType: 'DA2',
    },
    separationAu: 0.36,
    orbitalPeriodS: 50.13 * 365.25 * 86400,
    phaseRad: 0.95,
    inclinationRad: 0.24,
    massFraction: 0.33,
  },
  procyon: {
    id: 'companion',
    name: 'Procyon B',
    star: {
      class: 'D',
      radiusM: 0.012 * R_SUN_M,
      temperatureK: 7_740,
      color: [0.95, 0.95, 1.0],
      luminosityClass: 'D',
      archetype: 'white-dwarf',
      spectralType: 'DQZ',
    },
    separationAu: 0.34,
    orbitalPeriodS: 40.82 * 365.25 * 86400,
    phaseRad: 1.35,
    inclinationRad: 0.20,
    massFraction: 0.29,
  },
});

export function resolveCatalogBinaryCompanion(starIdOrName?: string): BinaryCompanion | undefined {
  const key = (starIdOrName ?? '')
    .toLowerCase()
    .replace(/^.*:/, '')
    .trim()
    .replace(/\s+/g, '-');
  return CATALOG_BINARY_COMPANIONS[key];
}

/**
 * Resolve rich spectral & luminosity-class properties for catalog and authored stars.
 */
export function parseCatalogSpectralType(
  spectralClass: StarClass,
  spectralType?: string,
  starIdOrName?: string,
  subtitle?: string,
): Star {
  const idKey = (starIdOrName ?? '').toLowerCase().replace(/^.*:/, '').trim();
  const ov = CATALOG_STAR_OVERRIDES[idKey];
  if (ov) {
    const base = starProfile(ov.class ?? spectralClass, ov.archetype ?? 'main-sequence');
    return { ...base, ...ov };
  }

  const raw = `${spectralType ?? ''} ${subtitle ?? ''}`;
  if (/\bpulsar\b|\bPSR\b/i.test(raw)) {
    const base = starProfile('D', 'pulsar');
    return { ...base, ...(spectralType ? { spectralType } : {}) };
  }
  if (/\bwolf[- ]?rayet\b|\bW[NCO][0-9]?/i.test(raw)) {
    const base = starProfile('O', 'wolf-rayet');
    return { ...base, ...(spectralType ? { spectralType } : {}) };
  }
  let archetype: StarArchetype = 'main-sequence';
  let luminosityClass: StarLuminosityClass = 'V';
  let resolvedClass: StarClass = spectralClass;

  if (/\bwhite\s*dwarf\b|^D[A-Z0-9]?/i.test(raw)) {
    archetype = 'white-dwarf';
    luminosityClass = 'D';
    resolvedClass = 'D';
  } else if (/\bbrown\s*dwarf\b|^[LTY][0-9]/i.test(raw)) {
    archetype = 'brown-dwarf';
    luminosityClass = 'L';
    resolvedClass = 'L';
  } else if (/Ia|Ib|\bsupergiant\b/i.test(raw)) {
    archetype = 'supergiant';
    luminosityClass = /Ib/i.test(raw) ? 'Ib' : 'Ia';
  } else if (/III|II|\b(red|orange|yellow|blue)\s+giant\b/i.test(raw)) {
    archetype = 'giant';
    luminosityClass = 'III';
  } else if (/IV/i.test(raw)) {
    luminosityClass = 'IV';
  }

  const base = starProfile(resolvedClass, archetype);
  return {
    ...base,
    luminosityClass,
    ...(spectralType ? { spectralType } : {}),
  };
}
