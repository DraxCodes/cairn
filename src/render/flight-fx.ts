/**
 * Lightweight 60 FPS drive-specific visual FX overlay for continuous v2 flight.
 *
 * Each drive renders a distinct radial motion feel on `#flight-fx` while keeping
 * `#stage` (and its live stars/galaxies) visible underneath.
 */

export interface FlightFxHandle {
  render(driveId: string, intensity: number, timeS: number): void;
  clear(): void;
}

function hash01(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

export function createFlightFx(canvas: HTMLCanvasElement | null): FlightFxHandle {
  const ctx = canvas?.getContext('2d') ?? null;

  const ensureSize = (): { w: number; h: number } | null => {
    if (!canvas || !ctx) return null;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { w, h };
  };

  const clear = (): void => {
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };

  const render = (driveId: string, intensity: number, timeS: number): void => {
    const size = ensureSize();
    if (!size || !ctx) return;
    const { w, h } = size;
    ctx.clearRect(0, 0, w, h);

    const k = Math.max(0, Math.min(1, intensity));
    if (k <= 0.005) return;

    const cx = w * 0.5;
    const cy = h * 0.5;
    const maxR = Math.hypot(cx, cy);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    if (driveId === 'sublight') {
      // Gentle silver-white parallax dust motes drifting radially
      const count = 75;
      for (let i = 0; i < count; i += 1) {
        const angle = hash01(i * 3.1) * Math.PI * 2;
        const speed = 0.12 + hash01(i * 7.3) * 0.14;
        const phase = (hash01(i * 11.7) + timeS * speed) % 1;
        const r0 = Math.pow(phase, 1.5) * maxR;
        const r1 = Math.min(maxR, r0 + (6 + 18 * phase) * k);
        const alpha = Math.sin(phase * Math.PI) * 0.28 * k;
        ctx.strokeStyle = `rgba(215, 228, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * r0, cy + Math.sin(angle) * r0);
        ctx.lineTo(cx + Math.cos(angle) * r1, cy + Math.sin(angle) * r1);
        ctx.stroke();
      }
    } else if (driveId === 'transwarp') {
      // Luminous cyan/cobalt tunnel rings + fast radial energy streams
      const rings = 9;
      for (let i = 0; i < rings; i += 1) {
        const phase = (i / rings + timeS * 1.1) % 1;
        const radius = Math.pow(phase, 2.0) * maxR * 0.95;
        const alpha = Math.sin(phase * Math.PI) * 0.22 * k;
        ctx.strokeStyle = `rgba(80, 210, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.5 + 3.0 * phase;
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(4, radius), 0, Math.PI * 2);
        ctx.stroke();
      }
      const streams = 90;
      for (let i = 0; i < streams; i += 1) {
        const angle = hash01(i * 5.7) * Math.PI * 2;
        const speed = 0.8 + hash01(i * 2.9) * 0.7;
        const phase = (hash01(i * 13.1) + timeS * speed) % 1;
        const r0 = (0.08 + Math.pow(phase, 1.8) * 0.92) * maxR;
        const len = (35 + 140 * phase) * k;
        const alpha = Math.sin(phase * Math.PI) * 0.42 * k;
        ctx.strokeStyle = i % 3 === 0 ? `rgba(120, 240, 255, ${alpha.toFixed(3)})` : `rgba(110, 175, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * r0, cy + Math.sin(angle) * r0);
        ctx.lineTo(cx + Math.cos(angle) * (r0 + len), cy + Math.sin(angle) * (r0 + len));
        ctx.stroke();
      }
    } else if (driveId === 'slipstream') {
      // Iridescent violet-to-cyan curving subspace filaments + center glow
      const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, maxR * 0.35);
      glow.addColorStop(0, `rgba(175, 130, 255, ${(0.22 * k).toFixed(3)})`);
      glow.addColorStop(0.5, `rgba(60, 200, 255, ${(0.09 * k).toFixed(3)})`);
      glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);

      const filaments = 110;
      for (let i = 0; i < filaments; i += 1) {
        const baseAngle = hash01(i * 4.3) * Math.PI * 2;
        const twist = (hash01(i * 9.1) - 0.5) * 0.35;
        const speed = 1.1 + hash01(i * 6.7) * 0.9;
        const phase = (hash01(i * 17.3) + timeS * speed) % 1;
        const r0 = (0.05 + Math.pow(phase, 1.7) * 0.95) * maxR;
        const r1 = r0 + (45 + 160 * phase) * k;
        const a0 = baseAngle + twist * phase;
        const a1 = baseAngle + twist * (phase + 0.14);
        const alpha = Math.sin(phase * Math.PI) * 0.45 * k;
        ctx.strokeStyle =
          i % 2 === 0
            ? `rgba(195, 125, 255, ${alpha.toFixed(3)})`
            : `rgba(80, 235, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.5 + phase * 1.4;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a0) * r0, cy + Math.sin(a0) * r0);
        ctx.lineTo(cx + Math.cos(a1) * r1, cy + Math.sin(a1) * r1);
        ctx.stroke();
      }
    } else if (driveId === 'hyperdrive') {
      // Deep indigo-gold relativistic star-streaks + blue-shifted central lensing halo
      const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, maxR * 0.42);
      halo.addColorStop(0, `rgba(110, 155, 255, ${(0.24 * k).toFixed(3)})`);
      halo.addColorStop(0.45, `rgba(255, 200, 120, ${(0.08 * k).toFixed(3)})`);
      halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = halo;
      ctx.fillRect(0, 0, w, h);

      const beams = 130;
      for (let i = 0; i < beams; i += 1) {
        const angle = hash01(i * 6.1) * Math.PI * 2;
        const speed = 1.4 + hash01(i * 3.7) * 1.1;
        const phase = (hash01(i * 19.3) + timeS * speed) % 1;
        const r0 = (0.04 + Math.pow(phase, 1.5) * 0.96) * maxR;
        const len = (55 + 210 * phase) * k;
        const alpha = Math.sin(phase * Math.PI) * 0.52 * k;
        ctx.strokeStyle =
          i % 3 === 0
            ? `rgba(255, 215, 140, ${alpha.toFixed(3)})`
            : `rgba(130, 175, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.2 + phase * 1.6;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * r0, cy + Math.sin(angle) * r0);
        ctx.lineTo(cx + Math.cos(angle) * (r0 + len), cy + Math.sin(angle) * (r0 + len));
        ctx.stroke();
      }
    } else {
      // Warp (and Wormhole pulse): crisp radial white-blue star streaks + focal glow
      const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, maxR * 0.28);
      glow.addColorStop(0, `rgba(190, 225, 255, ${(0.18 * k).toFixed(3)})`);
      glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);

      const streaks = 120;
      for (let i = 0; i < streaks; i += 1) {
        const angle = hash01(i * 2.3) * Math.PI * 2;
        const speed = 0.75 + hash01(i * 8.9) * 0.75;
        const phase = (hash01(i * 15.1) + timeS * speed) % 1;
        const r0 = (0.06 + Math.pow(phase, 1.9) * 0.94) * maxR;
        const len = (24 + 130 * phase) * k;
        const alpha = Math.sin(phase * Math.PI) * 0.48 * k;
        ctx.strokeStyle =
          i % 4 === 0
            ? `rgba(255, 230, 190, ${alpha.toFixed(3)})`
            : `rgba(195, 225, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.35 + phase * 0.8;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * r0, cy + Math.sin(angle) * r0);
        ctx.lineTo(cx + Math.cos(angle) * (r0 + len), cy + Math.sin(angle) * (r0 + len));
        ctx.stroke();
      }
    }

    ctx.restore();
  };

  return { render, clear };
}
