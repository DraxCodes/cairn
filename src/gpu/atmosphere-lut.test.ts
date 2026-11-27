import { describe, expect, it } from 'vitest';
import {
  ATMO_ARCHETYPE_COUNT,
  ATMO_ARCHETYPE_FLOATS,
  ATMO_ARCHETYPES,
  ATMO_R_BOTTOM_KM,
  ATMO_R_TOP_KM,
  atmoRMuToTransmittanceUv,
  atmoTransmittanceUvToRMu,
  packAtmoArchetypeTable,
  profileToAtmoArchetype,
} from './atmosphere-lut';

describe('atmosphere-lut (Hillaire Sky-Atmosphere parameterization)', () => {
  it('defines 8 valid atmospheric archetypes with finite physical parameters', () => {
    expect(ATMO_ARCHETYPES.length).toBe(ATMO_ARCHETYPE_COUNT);
    for (const spec of ATMO_ARCHETYPES) {
      expect(spec.rayleighScaleHeightKm).toBeGreaterThan(0);
      expect(spec.mieScaleHeightKm).toBeGreaterThan(0);
      expect(spec.mieExtinctionMultiplier).toBeGreaterThanOrEqual(1);
      expect(spec.mieG).toBeGreaterThanOrEqual(0);
      expect(spec.mieG).toBeLessThan(0.99);
      expect(spec.visualGain).toBeGreaterThan(0);
      for (const v of [...spec.rayleighBetaKm, ...spec.mieBetaScatKm, ...spec.absorptionBetaKm]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
    }

    const packed = packAtmoArchetypeTable();
    expect(packed.length).toBe(ATMO_ARCHETYPE_COUNT * ATMO_ARCHETYPE_FLOATS);
    for (let i = 0; i < packed.length; i += 1) {
      expect(Number.isFinite(packed[i])).toBe(true);
    }
  });

  it('maps every body visual profile 0..14 cleanly to an archetype layer 0..7', () => {
    for (let profile = 0; profile <= 14; profile += 1) {
      const layer = profileToAtmoArchetype(profile);
      expect(layer).toBeGreaterThanOrEqual(0);
      expect(layer).toBeLessThan(ATMO_ARCHETYPE_COUNT);
    }
    expect(profileToAtmoArchetype(2)).toBe(0); // Earth
    expect(profileToAtmoArchetype(1)).toBe(1); // Venus
    expect(profileToAtmoArchetype(3)).toBe(2); // Mars
    expect(profileToAtmoArchetype(4)).toBe(3); // Jupiter
    expect(profileToAtmoArchetype(5)).toBe(3); // Saturn
    expect(profileToAtmoArchetype(6)).toBe(4); // Uranus
    expect(profileToAtmoArchetype(7)).toBe(5); // Neptune
    expect(profileToAtmoArchetype(11)).toBe(6); // Titan
    expect(profileToAtmoArchetype(12)).toBe(7); // Pluto
    expect(profileToAtmoArchetype(9)).toBe(7); // Cryo moons
  });

  it('round-trips Hillaire transmittance (rKm, muS) <-> texel-centered UV accurately', () => {
    const probes: readonly [number, number][] = [
      [ATMO_R_BOTTOM_KM, 1.0],
      [ATMO_R_BOTTOM_KM + 8, 0.35],
      [ATMO_R_BOTTOM_KM + 35, 0.0],
      [ATMO_R_BOTTOM_KM + 65, -0.1],
      [ATMO_R_TOP_KM - 2, 0.8],
    ];
    for (const [rKm, mu] of probes) {
      const [u, v] = atmoRMuToTransmittanceUv(rKm, mu);
      expect(u).toBeGreaterThan(0);
      expect(u).toBeLessThan(1);
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThan(1);
      const [rOut, muOut] = atmoTransmittanceUvToRMu(u, v);
      expect(Math.abs(rOut - rKm)).toBeLessThan(0.25);
      expect(Math.abs(muOut - mu)).toBeLessThan(0.01);
    }
  });
});
