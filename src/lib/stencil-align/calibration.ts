import { isValidPlacement, MAX_PLACEMENT_OFFSET, placeBoardPoint, placeBoardRing, type BoardPlacement, type QuarterTurn, type StencilPlacementPlans } from '../stencil-placement';
import { applyHomography, solveHomography, type Vec2 } from './homography';
import type { BoardInstance } from './match';
import { jigPlacementFromInstance, type PrintSide } from './placement';
import type { Quad } from './quad';

// This is a review threshold, not a guarantee about paste transfer. A user must
// still compare the rendered, printable position with the openings before applying.
export const PHOTO_ALIGNMENT_REVIEW_MM = 0.25;
const MIN_MATCH_SHARE = 0.8;

type Point = readonly [number, number];
function roundOffset(value: number) { return Math.round(value * 100) / 100 || 0; }
function limitOffset(value: number) { return roundOffset(Math.max(-MAX_PLACEMENT_OFFSET, Math.min(MAX_PLACEMENT_OFFSET, value))); }

/** Undo the physical sheet flip to draw what the actual tray places on this photo. */
export function boardPointInPhoto(placement: BoardPlacement, side: PrintSide, [x, y]: Point): Vec2 {
  const [u, v] = placeBoardPoint(placement, [x, side === 'bottom' ? -y : y]);
  return [u, (placement.stencilFlipped ? -v : v) || 0];
}

/** Maximum extra position error introduced by snapping to printable geometry. */
export function assessAutoPlacement(instance: BoardInstance, side: PrintSide, points: readonly Point[]) {
  const j = jigPlacementFromInstance(instance, side);
  const placement: BoardPlacement = { x: roundOffset(j.x), y: roundOffset(j.y), quarter: j.quarter,
    ...(j.stencilFlipped ? { stencilFlipped: true } : {}) };
  const cos = Math.cos(instance.rotation) * instance.scale;
  const sin = Math.sin(instance.rotation) * instance.scale;
  let maxDisplacement = 0;
  for (const [x, y] of points) {
    const mx = instance.mirrored ? -x : x;
    const [sx, sy] = boardPointInPhoto(placement, side, [x, y]);
    maxDisplacement = Math.max(maxDisplacement, Math.hypot(
      cos * mx - sin * y + instance.x - sx,
      sin * mx + cos * y + instance.y - sy,
    ));
  }
  return { placement, maxDisplacement, requiresCalibration: !isValidPlacement(placement)
    || !points.length || !Number.isFinite(maxDisplacement + instance.rms)
    || instance.total < 3 || instance.inliers / instance.total < MIN_MATCH_SHARE
    || maxDisplacement + instance.rms > PHOTO_ALIGNMENT_REVIEW_MM };
}

export function photoCalibrationMap(quad: Quad, width: number, height: number) {
  if (width <= 0 || height <= 0 || !Number.isFinite(width + height)) return null;
  for (let i = 0; i < 4; i++) {
    const a = quad[i], b = quad[(i + 1) % 4], c = quad[(i + 2) % 4];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (!Number.isFinite(cross) || cross <= 1) return null;
  }
  const sheet: Quad = [[-width / 2, height / 2], [width / 2, height / 2],
    [width / 2, -height / 2], [-width / 2, -height / 2]];
  try {
    const forward = solveHomography(sheet, quad);
    const inverse = solveHomography(quad, sheet);
    return { sheetToPhoto: (p: Vec2) => applyHomography(forward, p), photoToSheet: (p: Vec2) => applyHomography(inverse, p) };
  } catch { return null; }
}

/** Both controls operate around the held center as seen in the photo. */
export function flipPhotoPlacement(p: BoardPlacement): BoardPlacement {
  return { ...p, y: -p.y || 0, stencilFlipped: !p.stencilFlipped };
}
export function rotatePhotoPlacement(p: BoardPlacement): BoardPlacement {
  return { ...p, quarter: ((p.quarter + (p.stencilFlipped ? 3 : 1)) % 4) as QuarterTurn };
}
export function placePhotoCenter(p: BoardPlacement, [x, y]: Point): BoardPlacement {
  return { ...p, x: limitOffset(x), y: limitOffset(p.stencilFlipped ? -y : y) };
}

/** A starting point only: never persist it until the user confirms alignment. */
export function calibrationSeed(peer: BoardPlacement | null, sheetX: number, sheetY: number, boardX: number, boardY: number): BoardPlacement {
  const start: BoardPlacement = { x: 0, y: 0, quarter: 0 };
  if (!peer) return start;
  const maxX = Math.max(0, (sheetX - boardX) / 2), maxY = Math.max(0, (sheetY - boardY) / 2);
  const [x, y] = boardPointInPhoto(peer, 'top', [0, 0]);
  return placePhotoCenter(start, [
    Math.max(-maxX, Math.min(maxX, -x)),
    Math.max(-maxY, Math.min(maxY, -y)),
  ]);
}

export function placementFitsPhoto(placement: BoardPlacement, side: PrintSide, outline: readonly Point[], width: number, height: number) {
  if (!isValidPlacement(placement)) return false;
  return placeBoardRing(outline, side, placement).every(([x, y]) => Math.abs(x) <= width / 2 + .01 && Math.abs(y) <= height / 2 + .01);
}

/** Applying one side never erases an existing placement for its peer. */
export function resolvePhotoPlans(current: StencilPlacementPlans, changes: StencilPlacementPlans): StencilPlacementPlans | null {
  if (!isValidPlacement(changes.top) && !isValidPlacement(changes.bottom)) return null;
  return { top: isValidPlacement(changes.top) ? changes.top : current.top,
    bottom: isValidPlacement(changes.bottom) ? changes.bottom : current.bottom };
}
