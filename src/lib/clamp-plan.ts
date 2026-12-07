import { platterHalfXY, windowHalfXY, type AppConfig } from '../stores/config';
import { orientBoardRing, type JigPrintSide } from './component-relief';
import { activeBoardPlacement, boardOutlineForPlacement, frameContactAllowance, isValidPlacement, placeBoardRing,
  sharedSlotProfile, sharedStencilSheetActive, STENCIL_SIDES, type BoardPlacement } from './stencil-placement';

/** Same centred, per-axis nominal dimensions as the jig model. SVG masks compute the
 * visible contact as metal sheet minus window, including zero overlap cases.
 * This is a plan of the grip, not a pad/printing-opening preview.
 */
export function clampPlan(c: AppConfig) {
  const platter = platterHalfXY(c), window = windowHalfXY(c);
  // Explicit zero means square corners, matching plater_radius()/get_polys().
  const { compact } = sharedSlotProfile(c);
  const radius = compact ? 0 : Math.max(0, Math.min(c.platterCornerRadius ?? 4.5, Math.min(platter.hx, platter.hy) - .5));
  const windowRadius = Math.min(radius, c.windowGap + .5);
  const hasPlacement = sharedStencilSheetActive(c)
    ? STENCIL_SIDES.some(side => isValidPlacement(c.stencilPlacements[side])) : !!activeBoardPlacement(c);
  const loss = hasPlacement && !compact ? frameContactAllowance(c) : 0;
  const halfX = Math.max(c.stencilSizeX / 2, window.hx + loss, c.pcbSizeX / 2);
  const halfY = Math.max(c.stencilSizeY / 2, window.hy + loss, c.pcbSizeY / 2);
  const scale = Math.min(264 / Math.max(1, halfX * 2), 142 / Math.max(1, halfY * 2));
  const rect = (hx: number, hy: number, r = 0) => ({ x: -hx * scale, y: -hy * scale,
    width: hx * 2 * scale, height: hy * 2 * scale, rx: r * scale });
  return {
    scale,
    sheet: rect(c.stencilSizeX / 2, c.stencilSizeY / 2),
    platter: rect(platter.hx, platter.hy, radius),
    window: rect(window.hx + loss, window.hy + loss, windowRadius),
    gripX: Math.max(0, c.stencilSizeX / 2 - window.hx - loss),
    gripY: Math.max(0, c.stencilSizeY / 2 - window.hy - loss),
  };
}

export function pcbPlanPath(outline: readonly (readonly [number, number])[], holes: readonly (readonly (readonly [number, number])[])[], width: number, height: number) {
  const ring = (points: readonly (readonly [number, number])[]) => points.length >= 3
    ? `M${points.map(([x, y]) => `${x},${y}`).join('L')}Z` : '';
  return outline.length >= 3 ? [ring(outline), ...holes.map(ring)].join(' ')
    : `M${-width / 2},${-height / 2}h${width}v${height}h${-width}Z`;
}

/** Independent of clamp dimensions so changing grip need not retrace an outline. */
export function clampBoardPaths(c: AppConfig): Array<{ side: JigPrintSide | null; path: string }> {
  function placedPath(side: JigPrintSide, pose: BoardPlacement) {
    return pcbPlanPath(placeBoardRing(boardOutlineForPlacement(c), side, pose),
      c.pcbOutlineHoles.map(ring => placeBoardRing(ring, side, pose)), c.pcbSizeX, c.pcbSizeY);
  }
  if (sharedStencilSheetActive(c)) {
    // The stored poses already live in fixture coordinates. Render them as
    // specified even for an invalid combination; the existing warnings explain
    // why unlike physical sheet orientations cannot produce a shared tray.
    return STENCIL_SIDES.flatMap(side => {
      const pose = c.stencilPlacements[side];
      return isValidPlacement(pose) ? [{ side, path: placedPath(side, pose) }] : [];
    });
  }
  const pose = activeBoardPlacement(c);
  return [{ side: null, path: pose ? placedPath(c.jigPrintSide, pose)
    : pcbPlanPath(orientBoardRing(c.pcbOutlinePoints, c.jigPrintSide),
      c.pcbOutlineHoles.map(ring => orientBoardRing(ring, c.jigPrintSide)), c.pcbSizeX, c.pcbSizeY) }];
}
