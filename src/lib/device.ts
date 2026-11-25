/**
 * The device pixel ratio the render works at.
 *
 * Clamped to `[1, 2]` because a 3× phone panel quadruples the fragment work for no visible gain, and
 * floored at 1 so a browser reporting 0 or a fractional value cannot produce a zero-sized backing
 * store. It lives here, once, because **two** things depend on agreeing: the canvas backing store
 * (`renderer.ts` resize) and the pointer → device-pixel conversion for the field's hit test
 * (`main.ts`). Two copies of the clamp would silently disagree the day one is tuned.
 *
 * Throws in a worker or under Node, where there is no `window`; every caller is a browser frame path.
 */
export function renderPixelRatio(): number {
  return Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
}