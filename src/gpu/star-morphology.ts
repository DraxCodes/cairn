/**
 * Pure Stellar Morphology Mapper (`resolveStarMorphology`) translating any `Star`
 * (O/B/A/F/G/K/M main sequence, giants, supergiants, white dwarfs, brown dwarfs)
 * into GPU-ready convection, spot, atmosphere, wind, and scale parameters.
 */

import { starProfile, type Star, type StarArchetype, type StarClass } from '../universe/system';

export interface StarMorphologyParams {
  /** Granulation cell spatial frequency (`2.8` supergiant giant cells .. `26.0` white dwarf). */
  readonly granuleFreq: number;
  /** Convective temperature/brightness contrast (`0.10` smooth radiative O/B .. `1.45` red supergiant). */
  readonly convectionContrast: number;
  /** `0..1` suppression of cool dark solar sunspots & filaments (`1.0` on O/B/A/white-dwarf). */
  readonly spotSuppression: number;
  /** `0..1` extended soft chromospheric/molecular envelope at the limb (giants & red supergiants). */
  readonly limbSoftness: number;
  /** `0..1` radiative blue-UV stellar wind aura & corona tint (`1.0` on O/B). */
  readonly windStyle: number;
  /** `0 = H-alpha arches`, `1 = radiative blue wind shocks`, `2 = RSG crimson plumes`, `3 = minimal dwarf`. */
  readonly prominenceMode: 0 | 1 | 2 | 3;
  /** Polar flattening ratio (`1.0` = sphere, `< 1.0` = oblate rapid rotator). */
  readonly oblateness: number;
  /** Presentation scale factor applied safely to `computeStarCoreRadius`. */
  readonly displayRadiusScale: number;
  /** `0 = standard`, `1 = pulsar (synchrotron jets)`, `2 = Wolf-Rayet (wind shell)`. */
  readonly exoticMode: 0 | 1 | 2;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function inferArchetype(star: Pick<Star, 'class' | 'archetype' | 'luminosityClass' | 'radiusM'>): StarArchetype {
  if (star.archetype) return star.archetype;
  if (star.class === 'D' || star.luminosityClass === 'D') return 'white-dwarf';
  if (star.class === 'L' || star.luminosityClass === 'L') return 'brown-dwarf';
  if (star.luminosityClass === 'Ia' || star.luminosityClass === 'Ib') return 'supergiant';
  if (star.luminosityClass === 'III' || star.luminosityClass === 'II') return 'giant';
  const rSun = star.radiusM / 6.957e8;
  if (rSun >= 40) return 'supergiant';
  if (rSun >= 10 && (star.class === 'G' || star.class === 'K' || star.class === 'M')) return 'giant';
  return 'main-sequence';
}

/**
 * Derive physical GPU rendering morphology from a star's spectral class, temperature, and archetype.
 */
export function resolveStarMorphology(star: Star): StarMorphologyParams {
  const archetype = inferArchetype(star);
  const cls: StarClass = star.class;
  const oblateness = clamp(star.oblateness ?? 1.0, 0.72, 1.0);

  if (archetype === 'pulsar') {
    return {
      granuleFreq: 28.0,
      convectionContrast: 0.12,
      spotSuppression: 1.0,
      limbSoftness: 0.0,
      windStyle: 1.0,
      prominenceMode: 3,
      oblateness: 1.0,
      displayRadiusScale: 0.34,
      exoticMode: 1,
    };
  }

  if (archetype === 'wolf-rayet') {
    return {
      granuleFreq: 6.5,
      convectionContrast: 0.32,
      spotSuppression: 1.0,
      limbSoftness: 0.34,
      windStyle: 1.0,
      prominenceMode: 1,
      oblateness: 0.96,
      displayRadiusScale: 1.12,
      exoticMode: 2,
    };
  }

  if (archetype === 'white-dwarf') {
    return {
      granuleFreq: 26.0,
      convectionContrast: 0.35,
      spotSuppression: 1.0,
      limbSoftness: 0.0,
      windStyle: 0.55,
      prominenceMode: 3,
      oblateness,
      displayRadiusScale: 0.62,
      exoticMode: 0,
    };
  }

  if (archetype === 'brown-dwarf') {
    return {
      granuleFreq: 5.5,
      convectionContrast: 1.20,
      spotSuppression: 0.65,
      limbSoftness: 0.14,
      windStyle: 0.0,
      prominenceMode: 3,
      oblateness,
      displayRadiusScale: 0.62,
      exoticMode: 0,
    };
  }

  if (archetype === 'supergiant') {
    const isHot = cls === 'O' || cls === 'B' || cls === 'A' || star.temperatureK >= 7000;
    if (isHot) {
      return {
        granuleFreq: 9.0,
        convectionContrast: 0.14,
        spotSuppression: 1.0,
        limbSoftness: 0.16,
        windStyle: cls === 'A' ? 0.68 : 1.0,
        prominenceMode: 1,
        oblateness,
        displayRadiusScale: 1.26,
        exoticMode: 0,
      };
    }
    return {
      granuleFreq: 2.8,
      convectionContrast: 1.45,
      spotSuppression: 0.72,
      limbSoftness: 0.42,
      windStyle: 0.25,
      prominenceMode: 2,
      oblateness,
      displayRadiusScale: 1.26,
      exoticMode: 0,
    };
  }

  if (archetype === 'giant') {
    const isHot = cls === 'O' || cls === 'B' || cls === 'A' || star.temperatureK >= 7000;
    if (isHot) {
      return {
        granuleFreq: 10.0,
        convectionContrast: 0.16,
        spotSuppression: 1.0,
        limbSoftness: 0.12,
        windStyle: 0.75,
        prominenceMode: 1,
        oblateness,
        displayRadiusScale: 1.14,
        exoticMode: 0,
      };
    }
    return {
      granuleFreq: 7.5,
      convectionContrast: 1.22,
      spotSuppression: 0.62,
      limbSoftness: 0.22,
      windStyle: 0.10,
      prominenceMode: 0,
      oblateness,
      displayRadiusScale: 1.14,
      exoticMode: 0,
    };
  }

  // Main sequence O/B/A/F/G/K/M
  switch (cls) {
    case 'O':
      return {
        granuleFreq: 10.0,
        convectionContrast: 0.08,
        spotSuppression: 1.0,
        limbSoftness: 0.15,
        windStyle: 1.0,
        prominenceMode: 1,
        oblateness,
        displayRadiusScale: 1.16,
        exoticMode: 0,
      };
    case 'B':
      return {
        granuleFreq: 10.0,
        convectionContrast: 0.10,
        spotSuppression: 1.0,
        limbSoftness: 0.14,
        windStyle: 1.0,
        prominenceMode: 1,
        oblateness,
        displayRadiusScale: 1.10,
        exoticMode: 0,
      };
    case 'A':
      return {
        granuleFreq: 11.5,
        convectionContrast: 0.24,
        spotSuppression: 1.0,
        limbSoftness: 0.06,
        windStyle: 0.55,
        prominenceMode: 1,
        oblateness,
        displayRadiusScale: 1.04,
        exoticMode: 0,
      };
    case 'F':
      return {
        granuleFreq: 14.0,
        convectionContrast: 0.78,
        spotSuppression: 0.28,
        limbSoftness: 0.02,
        windStyle: 0.12,
        prominenceMode: 0,
        oblateness,
        displayRadiusScale: 1.0,
        exoticMode: 0,
      };
    case 'G':
      return {
        granuleFreq: 16.0,
        convectionContrast: 1.0,
        spotSuppression: 0.0,
        limbSoftness: 0.0,
        windStyle: 0.0,
        prominenceMode: 0,
        oblateness,
        displayRadiusScale: 1.0,
        exoticMode: 0,
      };
    case 'K':
      return {
        granuleFreq: 18.0,
        convectionContrast: 1.08,
        spotSuppression: 0.0,
        limbSoftness: 0.03,
        windStyle: 0.0,
        prominenceMode: 0,
        oblateness,
        displayRadiusScale: 1.0,
        exoticMode: 0,
      };
    case 'M':
    default:
      return {
        granuleFreq: 22.0,
        convectionContrast: 1.15,
        spotSuppression: 0.0,
        limbSoftness: 0.08,
        windStyle: 0.0,
        prominenceMode: 0,
        oblateness,
        displayRadiusScale: 0.86,
        exoticMode: 0,
      };
  }
}

/**
 * Fallback morphology inferred solely from effective temperature when no full `Star` object is provided.
 */
export function defaultMorphologyForTemp(tempK: number): StarMorphologyParams {
  if (tempK >= 22_000) return resolveStarMorphology(starProfile('O'));
  if (tempK >= 10_500) return resolveStarMorphology(starProfile('B'));
  if (tempK >= 7_400) return resolveStarMorphology(starProfile('A'));
  if (tempK >= 6_300) return resolveStarMorphology(starProfile('F'));
  if (tempK >= 5_100) return resolveStarMorphology(starProfile('G'));
  if (tempK >= 3_800) return resolveStarMorphology(starProfile('K'));
  if (tempK >= 2_300) return resolveStarMorphology(starProfile('M'));
  return resolveStarMorphology(starProfile('L', 'brown-dwarf'));
}
