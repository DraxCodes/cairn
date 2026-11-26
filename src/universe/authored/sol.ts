/**
 * Sol, the compare-to-reality anchor (spec §3.6, §8 Q2).
 *
 * This is **data**, not code: real bodies with real radii, real semi-major axes, J2000 3D
 * Keplerian orbital elements `(a, e, i, Ω, ω, M0)`, major moons, planetary ring systems,
 * IAU dwarf planets, iconic comets, Main Asteroid Belt, Kuiper Belt, and Jupiter Trojans.
 *
 * Everything flows through the same `StarSystem` shape `generateSystem` returns.
 */

import {
  AU_M,
  SIZE_FRACTION,
  orbitalPeriodSeconds,
  starProfile,
  type Comet,
  type DwarfPlanet,
  type MinorBodyBelt,
  type Moon,
  type MoonClass,
  type Planet,
  type RingSystem,
  type StarSystem,
} from '../system';

/**
 * The authored node's own version, separate from `SYSTEM_VERSION`.
 */
export const SOL_VERSION = 2;

/**
 * Reserved v1 address for Sol. (v2 Sol is `v2/0.0.0.0.0.0` in `authored/index.ts`.)
 */
export const SOL_ADDRESS = 'v1/0.0.0';

const DEG = Math.PI / 180;
const HOUR = 3600;
const DAY = 86_400;
const JULIAN_YEAR = 365.25 * DAY;

interface SolMoonSpec {
  readonly id: string;
  readonly name: string;
  readonly class: MoonClass;
  /** Semi-major axis around parent body, km. */
  readonly semiMajorAxisKm: number;
  /** Mean radius, km. */
  readonly radiusKm: number;
  readonly eccentricity: number;
  readonly inclinationDeg: number;
  readonly ascendingNodeDeg: number;
  readonly argPeriapsisDeg: number;
  readonly meanAnomalyDeg: number;
  /** Orbital period, days. */
  readonly orbitalPeriodDays: number;
  readonly tiltDeg: number;
  readonly atmosphere: number;
  readonly hue: number;
  readonly surfaceSeed: number;
  readonly eclipticReference?: boolean;
}

interface SolPlanetSpec {
  readonly id: string;
  readonly name: string;
  readonly class: Planet['class'];
  /** Semi-major axis, astronomical units (J2000). */
  readonly semiMajorAxisAu: number;
  readonly eccentricity: number;
  readonly inclinationDeg: number;
  readonly ascendingNodeDeg: number;
  readonly longPerihelionDeg: number;
  readonly meanLongitudeDeg: number;
  /** Mean radius, metres. */
  readonly radiusM: number;
  /** Sidereal rotation period, seconds. Negative is retrograde. */
  readonly spinPeriodS: number;
  /** Axial tilt, degrees. */
  readonly tiltDeg: number;
  /** 0 = airless, 1 = thick. */
  readonly atmosphere: number;
  readonly hue: number;
  readonly surfaceSeed: number;
  readonly rings?: RingSystem | null;
  readonly moons?: readonly SolMoonSpec[];
}

interface SolDwarfSpec {
  readonly id: string;
  readonly name: string;
  readonly class: Planet['class'];
  readonly semiMajorAxisAu: number;
  readonly eccentricity: number;
  readonly inclinationDeg: number;
  readonly ascendingNodeDeg: number;
  readonly argPeriapsisDeg: number;
  readonly meanAnomalyDeg: number;
  readonly radiusM: number;
  readonly spinPeriodS: number;
  readonly tiltDeg: number;
  readonly atmosphere: number;
  readonly hue: number;
  readonly surfaceSeed: number;
  readonly moons?: readonly SolMoonSpec[];
}

interface SolCometSpec {
  readonly id: string;
  readonly name: string;
  readonly semiMajorAxisAu: number;
  readonly eccentricity: number;
  readonly inclinationDeg: number;
  readonly ascendingNodeDeg: number;
  readonly argPeriapsisDeg: number;
  readonly meanAnomalyDeg: number;
  readonly radiusM: number;
  readonly tailTint: readonly [number, number, number];
  readonly dustTint: readonly [number, number, number];
}

const PLANETS: readonly SolPlanetSpec[] = Object.freeze([
  {
    id: 'mercury',
    name: 'Mercury',
    class: 'rock',
    semiMajorAxisAu: 0.38709893,
    eccentricity: 0.20563069,
    inclinationDeg: 7.00487,
    ascendingNodeDeg: 48.33167,
    longPerihelionDeg: 77.45645,
    meanLongitudeDeg: 252.25084,
    radiusM: 2.4397e6,
    spinPeriodS: 58.646 * DAY,
    tiltDeg: 0.034,
    atmosphere: 0,
    hue: 0.45,
    surfaceSeed: 0.13,
  },
  {
    id: 'venus',
    name: 'Venus',
    class: 'rock',
    semiMajorAxisAu: 0.72333199,
    eccentricity: 0.00677323,
    inclinationDeg: 3.39471,
    ascendingNodeDeg: 76.68069,
    longPerihelionDeg: 131.53298,
    meanLongitudeDeg: 181.97973,
    radiusM: 6.0518e6,
    spinPeriodS: -243.025 * DAY,
    tiltDeg: 177.4,
    atmosphere: 1.0,
    hue: 0.78,
    surfaceSeed: 0.29,
  },
  {
    id: 'earth',
    name: 'Earth',
    class: 'ocean',
    semiMajorAxisAu: 1.00000011,
    eccentricity: 0.01671022,
    inclinationDeg: 0.00005,
    ascendingNodeDeg: 348.73936,
    longPerihelionDeg: 102.94719,
    meanLongitudeDeg: 100.46435,
    radiusM: 6.371e6,
    spinPeriodS: 23.9344696 * HOUR,
    tiltDeg: 23.439281,
    atmosphere: 0.85,
    hue: 0.3,
    surfaceSeed: 0.5,
    moons: [
      {
        id: 'luna',
        name: 'Moon',
        class: 'rock',
        semiMajorAxisKm: 384_400,
        radiusKm: 1_737.4,
        eccentricity: 0.0549,
        inclinationDeg: 5.145,
        ascendingNodeDeg: 125.08,
        argPeriapsisDeg: 318.15,
        meanAnomalyDeg: 135.27,
        orbitalPeriodDays: 27.321661,
        tiltDeg: 1.54,
        atmosphere: 0,
        hue: 0.52,
        surfaceSeed: 0.71,
        eclipticReference: true,
      },
    ],
  },
  {
    id: 'mars',
    name: 'Mars',
    class: 'rock',
    semiMajorAxisAu: 1.52366231,
    eccentricity: 0.09341233,
    inclinationDeg: 1.85061,
    ascendingNodeDeg: 49.57854,
    longPerihelionDeg: 336.04084,
    meanLongitudeDeg: 355.45332,
    radiusM: 3.3895e6,
    spinPeriodS: 24.622962 * HOUR,
    tiltDeg: 25.19,
    atmosphere: 0.15,
    hue: 0.18,
    surfaceSeed: 0.67,
    moons: [
      {
        id: 'phobos',
        name: 'Phobos',
        class: 'rock',
        semiMajorAxisKm: 9_376,
        radiusKm: 11.27,
        eccentricity: 0.0151,
        inclinationDeg: 1.093,
        ascendingNodeDeg: 169.2,
        argPeriapsisDeg: 150.2,
        meanAnomalyDeg: 92.4,
        orbitalPeriodDays: 0.31891,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.36,
        surfaceSeed: 0.42,
      },
      {
        id: 'deimos',
        name: 'Deimos',
        class: 'rock',
        semiMajorAxisKm: 23_463,
        radiusKm: 6.2,
        eccentricity: 0.00033,
        inclinationDeg: 0.93,
        ascendingNodeDeg: 316.6,
        argPeriapsisDeg: 260.7,
        meanAnomalyDeg: 210.5,
        orbitalPeriodDays: 1.263,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.42,
        surfaceSeed: 0.88,
      },
    ],
  },
  {
    id: 'jupiter',
    name: 'Jupiter',
    class: 'gas',
    semiMajorAxisAu: 5.20336301,
    eccentricity: 0.04839266,
    inclinationDeg: 1.3053,
    ascendingNodeDeg: 100.55615,
    longPerihelionDeg: 14.75385,
    meanLongitudeDeg: 34.40438,
    radiusM: 6.9911e7,
    spinPeriodS: 9.925 * HOUR,
    tiltDeg: 3.13,
    atmosphere: 1.0,
    hue: 0.55,
    surfaceSeed: 0.21,
    rings: {
      innerRadiusRatio: 1.28,
      outerRadiusRatio: 1.82,
      color: [0.68, 0.58, 0.48],
      opacity: 0.12,
      seed: 0.19,
      style: 0,
    },
    moons: [
      {
        id: 'io',
        name: 'Io',
        class: 'volcanic',
        semiMajorAxisKm: 421_700,
        radiusKm: 1_821.6,
        eccentricity: 0.0041,
        inclinationDeg: 0.05,
        ascendingNodeDeg: 43.98,
        argPeriapsisDeg: 84.13,
        meanAnomalyDeg: 342.02,
        orbitalPeriodDays: 1.769138,
        tiltDeg: 0,
        atmosphere: 0.04,
        hue: 0.14,
        surfaceSeed: 0.31,
      },
      {
        id: 'europa',
        name: 'Europa',
        class: 'ice',
        semiMajorAxisKm: 671_034,
        radiusKm: 1_560.8,
        eccentricity: 0.009,
        inclinationDeg: 0.47,
        ascendingNodeDeg: 219.11,
        argPeriapsisDeg: 88.97,
        meanAnomalyDeg: 171.02,
        orbitalPeriodDays: 3.551181,
        tiltDeg: 0.1,
        atmosphere: 0.05,
        hue: 0.38,
        surfaceSeed: 0.53,
      },
      {
        id: 'ganymede',
        name: 'Ganymede',
        class: 'rock',
        semiMajorAxisKm: 1_070_412,
        radiusKm: 2_634.1,
        eccentricity: 0.0013,
        inclinationDeg: 0.2,
        ascendingNodeDeg: 63.55,
        argPeriapsisDeg: 192.42,
        meanAnomalyDeg: 317.54,
        orbitalPeriodDays: 7.154553,
        tiltDeg: 0.2,
        atmosphere: 0.02,
        hue: 0.48,
        surfaceSeed: 0.64,
      },
      {
        id: 'callisto',
        name: 'Callisto',
        class: 'rock',
        semiMajorAxisKm: 1_882_709,
        radiusKm: 2_410.3,
        eccentricity: 0.0074,
        inclinationDeg: 0.19,
        ascendingNodeDeg: 298.85,
        argPeriapsisDeg: 52.64,
        meanAnomalyDeg: 181.41,
        orbitalPeriodDays: 16.689018,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.62,
        surfaceSeed: 0.85,
      },
    ],
  },
  {
    id: 'saturn',
    name: 'Saturn',
    class: 'gas',
    semiMajorAxisAu: 9.53707032,
    eccentricity: 0.0541506,
    inclinationDeg: 2.48446,
    ascendingNodeDeg: 113.71504,
    longPerihelionDeg: 92.43194,
    meanLongitudeDeg: 49.94432,
    radiusM: 5.8232e7,
    spinPeriodS: 10.656 * HOUR,
    tiltDeg: 26.73,
    atmosphere: 1.0,
    hue: 0.75,
    surfaceSeed: 0.44,
    rings: {
      innerRadiusRatio: 1.24,
      outerRadiusRatio: 2.32,
      color: [0.84, 0.78, 0.66],
      opacity: 0.9,
      seed: 0.44,
      style: 1,
    },
    moons: [
      {
        id: 'mimas',
        name: 'Mimas',
        class: 'ice',
        semiMajorAxisKm: 185_539,
        radiusKm: 198.2,
        eccentricity: 0.0196,
        inclinationDeg: 1.574,
        ascendingNodeDeg: 173.0,
        argPeriapsisDeg: 332.5,
        meanAnomalyDeg: 14.2,
        orbitalPeriodDays: 0.942422,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.55,
        surfaceSeed: 0.17,
      },
      {
        id: 'enceladus',
        name: 'Enceladus',
        class: 'ice',
        semiMajorAxisKm: 237_948,
        radiusKm: 252.1,
        eccentricity: 0.0047,
        inclinationDeg: 0.019,
        ascendingNodeDeg: 342.4,
        argPeriapsisDeg: 179.9,
        meanAnomalyDeg: 199.5,
        orbitalPeriodDays: 1.370218,
        tiltDeg: 0,
        atmosphere: 0.08,
        hue: 0.65,
        surfaceSeed: 0.25,
      },
      {
        id: 'tethys',
        name: 'Tethys',
        class: 'ice',
        semiMajorAxisKm: 294_619,
        radiusKm: 531.1,
        eccentricity: 0.0001,
        inclinationDeg: 1.12,
        ascendingNodeDeg: 259.8,
        argPeriapsisDeg: 45.2,
        meanAnomalyDeg: 88.7,
        orbitalPeriodDays: 1.887802,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.52,
        surfaceSeed: 0.39,
      },
      {
        id: 'dione',
        name: 'Dione',
        class: 'ice',
        semiMajorAxisKm: 377_396,
        radiusKm: 561.4,
        eccentricity: 0.0022,
        inclinationDeg: 0.019,
        ascendingNodeDeg: 290.2,
        argPeriapsisDeg: 284.1,
        meanAnomalyDeg: 357.6,
        orbitalPeriodDays: 2.736915,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.48,
        surfaceSeed: 0.51,
      },
      {
        id: 'rhea',
        name: 'Rhea',
        class: 'ice',
        semiMajorAxisKm: 527_108,
        radiusKm: 763.8,
        eccentricity: 0.00126,
        inclinationDeg: 0.345,
        ascendingNodeDeg: 351.0,
        argPeriapsisDeg: 241.7,
        meanAnomalyDeg: 283.1,
        orbitalPeriodDays: 4.518212,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.44,
        surfaceSeed: 0.63,
      },
      {
        id: 'titan',
        name: 'Titan',
        class: 'haze',
        semiMajorAxisKm: 1_221_870,
        radiusKm: 2_574.7,
        eccentricity: 0.0288,
        inclinationDeg: 0.3485,
        ascendingNodeDeg: 28.06,
        argPeriapsisDeg: 180.53,
        meanAnomalyDeg: 163.31,
        orbitalPeriodDays: 15.945,
        tiltDeg: 0.3,
        atmosphere: 0.85,
        hue: 0.12,
        surfaceSeed: 0.77,
      },
      {
        id: 'iapetus',
        name: 'Iapetus',
        class: 'rock',
        semiMajorAxisKm: 3_560_820,
        radiusKm: 734.5,
        eccentricity: 0.02768,
        inclinationDeg: 15.47,
        ascendingNodeDeg: 81.1,
        argPeriapsisDeg: 271.6,
        meanAnomalyDeg: 112.4,
        orbitalPeriodDays: 79.3215,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.35,
        surfaceSeed: 0.91,
      },
    ],
  },
  {
    id: 'uranus',
    name: 'Uranus',
    class: 'ice',
    semiMajorAxisAu: 19.19126393,
    eccentricity: 0.04716771,
    inclinationDeg: 0.76986,
    ascendingNodeDeg: 74.22988,
    longPerihelionDeg: 170.96424,
    meanLongitudeDeg: 313.23218,
    radiusM: 2.5362e7,
    spinPeriodS: -17.24 * HOUR,
    tiltDeg: 97.77,
    atmosphere: 0.8,
    hue: 0.2,
    surfaceSeed: 0.58,
    rings: {
      innerRadiusRatio: 1.55,
      outerRadiusRatio: 2.02,
      color: [0.58, 0.72, 0.84],
      opacity: 0.24,
      seed: 0.67,
      style: 0,
    },
    moons: [
      {
        id: 'miranda',
        name: 'Miranda',
        class: 'ice',
        semiMajorAxisKm: 129_390,
        radiusKm: 235.8,
        eccentricity: 0.0013,
        inclinationDeg: 4.232,
        ascendingNodeDeg: 326.4,
        argPeriapsisDeg: 68.3,
        meanAnomalyDeg: 311.3,
        orbitalPeriodDays: 1.413479,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.58,
        surfaceSeed: 0.14,
      },
      {
        id: 'ariel',
        name: 'Ariel',
        class: 'ice',
        semiMajorAxisKm: 191_020,
        radiusKm: 578.9,
        eccentricity: 0.0012,
        inclinationDeg: 0.26,
        ascendingNodeDeg: 22.4,
        argPeriapsisDeg: 115.3,
        meanAnomalyDeg: 156.2,
        orbitalPeriodDays: 2.520379,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.62,
        surfaceSeed: 0.29,
      },
      {
        id: 'umbriel',
        name: 'Umbriel',
        class: 'rock',
        semiMajorAxisKm: 266_000,
        radiusKm: 584.7,
        eccentricity: 0.0039,
        inclinationDeg: 0.128,
        ascendingNodeDeg: 33.5,
        argPeriapsisDeg: 84.7,
        meanAnomalyDeg: 12.1,
        orbitalPeriodDays: 4.144177,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.45,
        surfaceSeed: 0.46,
      },
      {
        id: 'titania',
        name: 'Titania',
        class: 'ice',
        semiMajorAxisKm: 435_910,
        radiusKm: 788.4,
        eccentricity: 0.0011,
        inclinationDeg: 0.34,
        ascendingNodeDeg: 99.8,
        argPeriapsisDeg: 284.4,
        meanAnomalyDeg: 24.6,
        orbitalPeriodDays: 8.706234,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.48,
        surfaceSeed: 0.68,
      },
      {
        id: 'oberon',
        name: 'Oberon',
        class: 'rock',
        semiMajorAxisKm: 583_520,
        radiusKm: 761.4,
        eccentricity: 0.0014,
        inclinationDeg: 0.058,
        ascendingNodeDeg: 279.8,
        argPeriapsisDeg: 104.4,
        meanAnomalyDeg: 283.1,
        orbitalPeriodDays: 13.463234,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.39,
        surfaceSeed: 0.83,
      },
    ],
  },
  {
    id: 'neptune',
    name: 'Neptune',
    class: 'ice',
    semiMajorAxisAu: 30.06896348,
    eccentricity: 0.00858587,
    inclinationDeg: 1.76917,
    ascendingNodeDeg: 131.72169,
    longPerihelionDeg: 44.97135,
    meanLongitudeDeg: 304.88003,
    radiusM: 2.4622e7,
    spinPeriodS: 16.11 * HOUR,
    tiltDeg: 28.32,
    atmosphere: 0.8,
    hue: 0.7,
    surfaceSeed: 0.82,
    rings: {
      innerRadiusRatio: 1.68,
      outerRadiusRatio: 2.54,
      color: [0.46, 0.58, 0.8],
      opacity: 0.14,
      seed: 0.83,
      style: 0,
    },
    moons: [
      {
        id: 'proteus',
        name: 'Proteus',
        class: 'rock',
        semiMajorAxisKm: 117_647,
        radiusKm: 210.0,
        eccentricity: 0.0005,
        inclinationDeg: 0.524,
        ascendingNodeDeg: 184.2,
        argPeriapsisDeg: 102.0,
        meanAnomalyDeg: 41.0,
        orbitalPeriodDays: 1.122315,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.42,
        surfaceSeed: 0.21,
      },
      {
        id: 'triton',
        name: 'Triton',
        class: 'ice',
        semiMajorAxisKm: 354_759,
        radiusKm: 1_353.4,
        eccentricity: 0.000016,
        inclinationDeg: 156.885,
        ascendingNodeDeg: 177.61,
        argPeriapsisDeg: 66.15,
        meanAnomalyDeg: 118.4,
        orbitalPeriodDays: 5.876854,
        tiltDeg: 0,
        atmosphere: 0.18,
        hue: 0.68,
        surfaceSeed: 0.74,
      },
    ],
  },
]);

const DWARF_PLANETS: readonly SolDwarfSpec[] = Object.freeze([
  {
    id: 'ceres',
    name: 'Ceres',
    class: 'rock',
    semiMajorAxisAu: 2.7675,
    eccentricity: 0.075823,
    inclinationDeg: 10.593,
    ascendingNodeDeg: 80.3055,
    argPeriapsisDeg: 73.5976,
    meanAnomalyDeg: 77.372,
    radiusM: 4.697e5,
    spinPeriodS: 9.074 * HOUR,
    tiltDeg: 4.0,
    atmosphere: 0,
    hue: 0.46,
    surfaceSeed: 0.19,
  },
  {
    id: 'pluto',
    name: 'Pluto',
    class: 'ice',
    semiMajorAxisAu: 39.482,
    eccentricity: 0.248807,
    inclinationDeg: 17.16,
    ascendingNodeDeg: 110.299,
    argPeriapsisDeg: 113.834,
    meanAnomalyDeg: 14.53,
    radiusM: 1.1883e6,
    spinPeriodS: -6.38723 * DAY,
    tiltDeg: 122.53,
    atmosphere: 0.12,
    hue: 0.24,
    surfaceSeed: 0.37,
    moons: [
      {
        id: 'charon',
        name: 'Charon',
        class: 'rock',
        semiMajorAxisKm: 19_591,
        radiusKm: 606.0,
        eccentricity: 0.0002,
        inclinationDeg: 0.08,
        ascendingNodeDeg: 223.05,
        argPeriapsisDeg: 146.1,
        meanAnomalyDeg: 95.0,
        orbitalPeriodDays: 6.38723,
        tiltDeg: 0,
        atmosphere: 0,
        hue: 0.44,
        surfaceSeed: 0.62,
      },
    ],
  },
  {
    id: 'haumea',
    name: 'Haumea',
    class: 'ice',
    semiMajorAxisAu: 43.116,
    eccentricity: 0.19642,
    inclinationDeg: 28.2137,
    ascendingNodeDeg: 122.167,
    argPeriapsisDeg: 239.041,
    meanAnomalyDeg: 218.205,
    radiusM: 7.98e5,
    spinPeriodS: 3.9154 * HOUR,
    tiltDeg: 28.0,
    atmosphere: 0,
    hue: 0.72,
    surfaceSeed: 0.54,
  },
  {
    id: 'makemake',
    name: 'Makemake',
    class: 'ice',
    semiMajorAxisAu: 45.43,
    eccentricity: 0.16126,
    inclinationDeg: 28.9835,
    ascendingNodeDeg: 79.62,
    argPeriapsisDeg: 294.834,
    meanAnomalyDeg: 165.514,
    radiusM: 7.15e5,
    spinPeriodS: 22.8266 * HOUR,
    tiltDeg: 29.0,
    atmosphere: 0.03,
    hue: 0.18,
    surfaceSeed: 0.78,
  },
  {
    id: 'eris',
    name: 'Eris',
    class: 'ice',
    semiMajorAxisAu: 67.864,
    eccentricity: 0.43607,
    inclinationDeg: 44.04,
    ascendingNodeDeg: 35.951,
    argPeriapsisDeg: 151.639,
    meanAnomalyDeg: 205.989,
    radiusM: 1.163e6,
    spinPeriodS: 25.9 * HOUR,
    tiltDeg: 78.0,
    atmosphere: 0.04,
    hue: 0.66,
    surfaceSeed: 0.91,
  },
]);

const COMETS: readonly SolCometSpec[] = Object.freeze([
  {
    id: 'halley',
    name: '1P/Halley',
    semiMajorAxisAu: 17.834144,
    eccentricity: 0.967143,
    inclinationDeg: 162.2627,
    ascendingNodeDeg: 58.4201,
    argPeriapsisDeg: 111.3325,
    meanAnomalyDeg: 38.384,
    radiusM: 5_500,
    tailTint: [0.44, 0.74, 1.0],
    dustTint: [0.98, 0.88, 0.68],
  },
  {
    id: '67p',
    name: '67P/C-G',
    semiMajorAxisAu: 3.4628,
    eccentricity: 0.64097,
    inclinationDeg: 7.0402,
    ascendingNodeDeg: 50.135,
    argPeriapsisDeg: 12.796,
    meanAnomalyDeg: 240.0,
    radiusM: 2_000,
    tailTint: [0.48, 0.78, 0.98],
    dustTint: [0.92, 0.84, 0.68],
  },
  {
    id: 'hale-bopp',
    name: 'Hale-Bopp',
    semiMajorAxisAu: 186.0,
    eccentricity: 0.99508,
    inclinationDeg: 89.43,
    ascendingNodeDeg: 282.47,
    argPeriapsisDeg: 130.59,
    meanAnomalyDeg: 0.42,
    radiusM: 30_000,
    tailTint: [0.52, 0.8, 1.0],
    dustTint: [1.0, 0.9, 0.72],
  },
]);

const BELTS: readonly MinorBodyBelt[] = Object.freeze([
  {
    id: 'main-asteroid-belt',
    name: 'Main Asteroid Belt',
    kind: 'asteroid',
    innerAu: 2.15,
    outerAu: 3.35,
    maxInclinationRad: 14 * DEG,
    count: 1800,
    color: [0.64, 0.58, 0.51],
    seed: 0.23,
  },
  {
    id: 'kuiper-belt',
    name: 'Kuiper Belt',
    kind: 'kuiper',
    innerAu: 30.2,
    outerAu: 50.0,
    maxInclinationRad: 22 * DEG,
    count: 2000,
    color: [0.56, 0.68, 0.82],
    seed: 0.61,
  },
  {
    id: 'jupiter-trojans',
    name: 'Jupiter Trojans',
    kind: 'trojan',
    innerAu: 5.05,
    outerAu: 5.38,
    maxInclinationRad: 18 * DEG,
    count: 450,
    color: [0.58, 0.52, 0.45],
    seed: 0.87,
    hostPlanetIndex: 4,
  },
]);

function mapMoon(parentId: string, spec: SolMoonSpec): Moon {
  return {
    id: spec.id,
    name: spec.name,
    parentId,
    class: spec.class,
    semiMajorAxisM: spec.semiMajorAxisKm * 1000,
    radiusM: spec.radiusKm * 1000,
    eccentricity: spec.eccentricity,
    inclinationRad: spec.inclinationDeg * DEG,
    ascendingNodeRad: spec.ascendingNodeDeg * DEG,
    argPeriapsisRad: spec.argPeriapsisDeg * DEG,
    meanAnomalyAtEpochRad: spec.meanAnomalyDeg * DEG,
    orbitalPeriodS: spec.orbitalPeriodDays * DAY,
    spinPeriodS: spec.orbitalPeriodDays * DAY,
    tiltRad: spec.tiltDeg * DEG,
    atmosphere: spec.atmosphere,
    hue: spec.hue,
    surfaceSeed: spec.surfaceSeed,
    eclipticReference: spec.eclipticReference,
  };
}

function wrapDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

function build(): StarSystem {
  const planets: Planet[] = PLANETS.map((spec, index) => {
    const semiMajorAxisM = spec.semiMajorAxisAu * AU_M;
    const argPeriapsisDeg = wrapDeg(spec.longPerihelionDeg - spec.ascendingNodeDeg);
    const meanAnomalyDeg = wrapDeg(spec.meanLongitudeDeg - spec.longPerihelionDeg);
    return {
      id: spec.id,
      index,
      name: spec.name,
      class: spec.class,
      semiMajorAxisM,
      radiusM: spec.radiusM,
      eccentricity: spec.eccentricity,
      inclinationRad: spec.inclinationDeg * DEG,
      ascendingNodeRad: spec.ascendingNodeDeg * DEG,
      argPeriapsisRad: argPeriapsisDeg * DEG,
      meanAnomalyAtEpochRad: meanAnomalyDeg * DEG,
      phaseRad: wrapDeg(spec.meanLongitudeDeg) * DEG,
      orbitalPeriodS: orbitalPeriodSeconds(semiMajorAxisM),
      spinPeriodS: spec.spinPeriodS,
      tiltRad: spec.tiltDeg * DEG,
      atmosphere: spec.atmosphere,
      hue: spec.hue,
      surfaceSeed: spec.surfaceSeed,
      sizeFraction: SIZE_FRACTION[spec.class],
      rings: spec.rings ?? null,
      moons: (spec.moons ?? []).map((m) => mapMoon(spec.id, m)),
    };
  });

  const dwarfPlanets: DwarfPlanet[] = DWARF_PLANETS.map((spec, index) => {
    const semiMajorAxisM = spec.semiMajorAxisAu * AU_M;
    const meanLonDeg = wrapDeg(spec.ascendingNodeDeg + spec.argPeriapsisDeg + spec.meanAnomalyDeg);
    return {
      id: spec.id,
      index,
      name: spec.name,
      class: spec.class,
      semiMajorAxisM,
      radiusM: spec.radiusM,
      eccentricity: spec.eccentricity,
      inclinationRad: spec.inclinationDeg * DEG,
      ascendingNodeRad: spec.ascendingNodeDeg * DEG,
      argPeriapsisRad: spec.argPeriapsisDeg * DEG,
      meanAnomalyAtEpochRad: spec.meanAnomalyDeg * DEG,
      phaseRad: meanLonDeg * DEG,
      orbitalPeriodS: orbitalPeriodSeconds(semiMajorAxisM),
      spinPeriodS: spec.spinPeriodS,
      tiltRad: spec.tiltDeg * DEG,
      atmosphere: spec.atmosphere,
      hue: spec.hue,
      surfaceSeed: spec.surfaceSeed,
      sizeFraction: 0.0038,
      rings: null,
      moons: (spec.moons ?? []).map((m) => mapMoon(spec.id, m)),
    };
  });

  const comets: Comet[] = COMETS.map((spec) => {
    const semiMajorAxisM = spec.semiMajorAxisAu * AU_M;
    return {
      id: spec.id,
      name: spec.name,
      semiMajorAxisM,
      eccentricity: spec.eccentricity,
      inclinationRad: spec.inclinationDeg * DEG,
      ascendingNodeRad: spec.ascendingNodeDeg * DEG,
      argPeriapsisRad: spec.argPeriapsisDeg * DEG,
      meanAnomalyAtEpochRad: spec.meanAnomalyDeg * DEG,
      orbitalPeriodS:
        spec.id === 'hale-bopp'
          ? 2534 * JULIAN_YEAR
          : orbitalPeriodSeconds(semiMajorAxisM),
      radiusM: spec.radiusM,
      tailTint: spec.tailTint,
      dustTint: spec.dustTint,
    };
  });

  return {
    version: SOL_VERSION,
    star: starProfile('G'),
    planets,
    dwarfPlanets,
    comets,
    belts: BELTS,
  };
}

export const SOL_SYSTEM: StarSystem = build();
