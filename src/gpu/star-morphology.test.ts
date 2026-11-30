import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow } from '../frame/address';
import { resolveRogueStarSystem } from '../render/v2-phenomenon-scene';
import {
  CATALOG_BINARY_COMPANIONS,
  parseCatalogSpectralType,
  resolveCatalogBinaryCompanion,
  starProfile,
} from '../universe/system';
import { resolveStarMorphology } from './star-morphology';

describe('star-morphology', () => {
  it('preserves Sol G2V canonical defaults', () => {
    const sol = resolveStarMorphology(starProfile('G'));
    expect(sol.granuleFreq).toBe(16.0);
    expect(sol.convectionContrast).toBe(1.0);
    expect(sol.spotSuppression).toBe(0.0);
    expect(sol.windStyle).toBe(0.0);
    expect(sol.prominenceMode).toBe(0);
    expect(sol.oblateness).toBe(1.0);
    expect(sol.displayRadiusScale).toBe(1.0);
  });

  it('suppresses solar spots/convection and enables radiative wind on O/B/A stars including Rigel and Sirius', () => {
    const rigel = parseCatalogSpectralType('B', 'B8Ia', 'rigel', 'B8Ia blue supergiant · 863 ly');
    const sirius = parseCatalogSpectralType('A', 'A1V', 'sirius');
    const oStar = starProfile('O');

    for (const s of [rigel, sirius, oStar]) {
      const m = resolveStarMorphology(s);
      expect(m.spotSuppression).toBe(1.0);
      expect(m.convectionContrast).toBeLessThan(0.3);
      expect(m.windStyle).toBeGreaterThan(0.5);
      expect(m.prominenceMode).toBe(1);
    }
    expect(rigel.archetype).toBe('supergiant');
    expect(rigel.spectralType).toBe('B8Ia');
  });

  it('gives red supergiants (Betelgeuse) and giants (Arcturus) colossal convective cells and extended envelopes', () => {
    const betelgeuse = parseCatalogSpectralType('M', undefined, 'betelgeuse', 'M1-M2 red supergiant');
    const arcturus = parseCatalogSpectralType('K', 'K1.5III', 'arcturus');
    const proxima = parseCatalogSpectralType('M', 'M5.5Ve', 'proxima-centauri');

    const mBetel = resolveStarMorphology(betelgeuse);
    const mArc = resolveStarMorphology(arcturus);
    const mProx = resolveStarMorphology(proxima);

    expect(betelgeuse.archetype).toBe('supergiant');
    expect(mBetel.granuleFreq).toBeLessThan(4.0);
    expect(mBetel.convectionContrast).toBeGreaterThan(1.3);
    expect(mBetel.limbSoftness).toBeGreaterThan(0.35);
    expect(mBetel.prominenceMode).toBe(2);
    expect(mBetel.displayRadiusScale).toBeGreaterThan(1.2);

    expect(arcturus.archetype).toBe('giant');
    expect(mArc.granuleFreq).toBeLessThan(10.0);
    expect(mArc.limbSoftness).toBeGreaterThan(0.15);

    expect(mProx.granuleFreq).toBeGreaterThan(18.0);
    expect(mProx.displayRadiusScale).toBeLessThan(1.0);
  });

  it('supports rapid-rotator oblateness (Altair/Vega) and compact dwarfs', () => {
    const altair = parseCatalogSpectralType('A', 'A7V', 'altair');
    const wd = starProfile('D', 'white-dwarf');
    const bd = starProfile('L', 'brown-dwarf');

    const mAltair = resolveStarMorphology(altair);
    const mWd = resolveStarMorphology(wd);
    const mBd = resolveStarMorphology(bd);

    expect(mAltair.oblateness).toBeLessThan(0.9);
    expect(mWd.spotSuppression).toBe(1.0);
    expect(mWd.prominenceMode).toBe(3);
    expect(mWd.displayRadiusScale).toBeLessThan(0.75);
    expect(mBd.prominenceMode).toBe(3);
    expect(mBd.convectionContrast).toBeGreaterThan(1.0);
  });

  it('resolves exotic pulsar/wolf-rayet morphology and catalog binary companions', () => {
    const pulsar = starProfile('D', 'pulsar');
    const wr = starProfile('O', 'wolf-rayet');

    const mPulsar = resolveStarMorphology(pulsar);
    const mWr = resolveStarMorphology(wr);

    expect(mPulsar.exoticMode).toBe(1);
    expect(mPulsar.windStyle).toBe(1.0);
    expect(mPulsar.displayRadiusScale).toBeLessThan(0.5);

    expect(mWr.exoticMode).toBe(2);
    expect(mWr.limbSoftness).toBeGreaterThan(0.25);
    expect(mWr.windStyle).toBe(1.0);

    expect(CATALOG_BINARY_COMPANIONS['alpha-centauri']?.name).toBe('Alpha Centauri B');
    expect(resolveCatalogBinaryCompanion('Sirius')?.star.archetype).toBe('white-dwarf');
    expect(resolveCatalogBinaryCompanion('Procyon')?.star.temperatureK).toBe(7740);

    const vela = parseCatalogSpectralType('B', 'PSR', 'vela-pulsar', 'PSR B0833-45 · 11.2 Hz spinning neutron pulsar');
    expect(vela.archetype).toBe('pulsar');
    expect(resolveStarMorphology(vela).exoticMode).toBe(1);

    const rogueSys = resolveRogueStarSystem('ugb-0', parseAddressOrThrow('v2/0.0.0.0.0.1'));
    expect(rogueSys.planets.length).toBe(0);
    expect(Number.isFinite(rogueSys.star.temperatureK) && rogueSys.star.temperatureK > 0).toBe(true);
    expect(Number.isFinite(rogueSys.star.radiusM) && rogueSys.star.radiusM > 0).toBe(true);
  });
});
