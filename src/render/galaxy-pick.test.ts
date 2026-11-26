import { describe, expect, it } from 'vitest';
import {
  V2_HOME_GALAXY_ADDRESS,
  galaxyRecipe,
  generateGalaxyV2,
  isSmbhAddress,
} from '../universe/v2';
import { pickGalaxyNode } from './galaxy-pick';

describe('pickGalaxyNode', () => {
  it('picks a star/SMBH directly in front of the camera and ignores objects behind it', () => {
    const galaxy = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const smbh = galaxy.stars.find((s) => isSmbhAddress(s.address))!;
    expect(smbh).toBeDefined();

    // Aim camera straight at the galactic centre / Sagittarius A* from home origin.
    const horiz = Math.hypot(smbh.x, smbh.z);
    const yaw = Math.atan2(-smbh.x, -smbh.z);
    const pitch = Math.atan2(smbh.y, horiz);

    const hit = pickGalaxyNode(
      galaxy,
      'ugb-0',
      recipe,
      { x: 0, y: 0, z: 0, yaw, pitch, target: { x: 0, y: 0, z: 0 } },
      1280,
      800,
      640,
      400,
      0,
    );

    expect(hit).not.toBeNull();
    expect(hit!.name).toBe('Sagittarius A*');
    expect(hit!.subtitle).toContain('supermassive black hole');

    // Look strictly away from the centre -> SMBH should not be picked at center screen.
    const behindHit = pickGalaxyNode(
      galaxy,
      'ugb-0',
      recipe,
      { x: 0, y: 0, z: 0, yaw: yaw + Math.PI, pitch: -pitch, target: { x: 0, y: 0, z: 0 } },
      1280,
      800,
      640,
      400,
      0,
    );
    expect(behindHit?.name).not.toBe('Sagittarius A*');
  });
});
