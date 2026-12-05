import { emptyPlacementPlans, isValidPlacement, MAX_PLACEMENT_OFFSET, placeBoardPoint, placeBoardRing, type BoardPlacement, type QuarterTurn, type StencilPlacementPlans } from '../stencil-placement';
import { applyHomography, solveHomography, type Vec2 } from './homography';
import type { BoardInstance, PadFeature, StencilBlob } from './match';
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

/** Opening evidence reported by the same photo matcher that produced the copy.
 * Blobs outside the copy's claimed indices cannot influence refinement. */
export interface PhotoAlignmentEvidence {
  features: readonly PadFeature[];
  blobs: readonly StencilBlob[];
}
export interface AutoPlacementAssessment {
  placement: BoardPlacement;
  maxDisplacement: number;
  requiresCalibration: boolean;
  matchedOpenings?: number;
  rmsResidual?: number;
  reviewReason?: 'geometry' | 'coverage' | 'residual' | 'ambiguous';
}

const MATCH_RADIUS = .4; // Correspondence limit used in the free-fit match.
const MAX_PRINTABLE_RMS = .16;
const MIN_SUPPORTED_SHARE = 2 / 3;
const MIN_SPREAD = .65;

function maxDifference(points: readonly Point[], free: (p: Point) => Vec2, printed: (p: Point) => Vec2) {
  let max = 0;
  for (const p of points) {
    const [a, b] = free(p), [x, y] = printed(p);
    max = Math.max(max, Math.hypot(a - x, b - y));
  }
  return max;
}

/** Match only claimed photo openings at the free-fit pose, with one occurrence
 * of each Gerber pad and each blob. Rotation can swap a pad's width and height. */
function photoCorrespondences(instance: BoardInstance, evidence: PhotoAlignmentEvidence, free: (p: Point) => Vec2) {
  const cell = (x: number, y: number) => `${Math.floor(x / MATCH_RADIUS)},${Math.floor(y / MATCH_RADIUS)}`;
  const buckets = new Map<string, Array<{ index: number; blob: StencilBlob }>>();
  const seen = new Set<number>();
  for (const index of instance.blobs) {
    if (seen.has(index)) continue;
    seen.add(index);
    const blob = evidence.blobs[index];
    if (!blob || ![blob.x, blob.y, blob.width, blob.height, blob.area].every(Number.isFinite) || blob.area <= 0) continue;
    const key = cell(blob.x, blob.y), bucket = buckets.get(key);
    if (bucket) bucket.push({ index, blob });
    else buckets.set(key, [{ index, blob }]);
  }
  const swap = Math.round(instance.rotation / (Math.PI / 2)) % 2 !== 0;
  const candidates: Array<{ feature: PadFeature; pad: number; index: number; blob: StencilBlob; distance: number }> = [];
  evidence.features.forEach((f, pad) => {
    const [x, y] = free([f.x, f.y]);
    const ix = Math.floor(x / MATCH_RADIUS), iy = Math.floor(y / MATCH_RADIUS);
    const width = swap ? f.height : f.width, height = swap ? f.width : f.height;
    for (let row = iy - 1; row <= iy + 1; row++) for (let col = ix - 1; col <= ix + 1; col++) {
      for (const { index, blob } of buckets.get(`${col},${row}`) ?? []) {
        const distance = (blob.x - x) ** 2 + (blob.y - y) ** 2;
        if (distance > MATCH_RADIUS ** 2 || blob.area < .35 * f.area || blob.area > 2.8 * f.area) continue;
        if (Math.abs(blob.width - width) > .4 + .35 * width || Math.abs(blob.height - height) > .4 + .35 * height) continue;
        candidates.push({ feature: f, pad, index, blob, distance });
      }
    }
  });
  candidates.sort((a, b) => a.distance - b.distance || a.pad - b.pad || a.index - b.index);
  const usedPads = new Set<number>(), usedBlobs = new Set<number>();
  return candidates.filter(({ pad, index }) => {
    if (usedPads.has(pad) || usedBlobs.has(index)) return false;
    usedPads.add(pad); usedBlobs.add(index);
    return true;
  });
}
function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}
function spansInBothAxes(points: readonly Point[], support: readonly PadFeature[]) {
  function span(values: readonly Point[], axis: 0 | 1) {
    let min = Infinity, max = -Infinity;
    for (const p of values) { min = Math.min(min, p[axis]); max = Math.max(max, p[axis]); }
    return max - min;
  }
  const coords = support.map(p => [p.x, p.y] as const);
  // A nearly one-dimensional pad row cannot safely qualify a partial match.
  return ([0, 1] as const).every(axis => {
    const length = span(points, axis);
    return Number.isFinite(length) && length >= 1 && span(coords, axis) >= length * MIN_SPREAD;
  });
}

/** Verify the actual exportable orientation and scale, then refine only the
 * translation. The free similarity fit identifies candidates; neither its
 * rotation nor scale can be passed into the physical jig. */
export function assessAutoPlacement(instance: BoardInstance, side: PrintSide, points: readonly Point[],
  evidence?: PhotoAlignmentEvidence): AutoPlacementAssessment {
  const j = jigPlacementFromInstance(instance, side);
  const placement: BoardPlacement = { x: roundOffset(j.x), y: roundOffset(j.y), quarter: j.quarter,
    ...(j.stencilFlipped ? { stencilFlipped: true } : {}) };
  const cos = Math.cos(instance.rotation) * instance.scale;
  const sin = Math.sin(instance.rotation) * instance.scale;
  const free = ([x, y]: Point): Vec2 => {
    const mx = instance.mirrored ? -x : x;
    return [cos * mx - sin * y + instance.x, sin * mx + cos * y + instance.y];
  };
  const maxDisplacement = maxDifference(points, free, p => boardPointInPhoto(placement, side, p));
  const reject = (reviewReason: NonNullable<AutoPlacementAssessment['reviewReason']>, diagnostics?: { matchedOpenings: number; rmsResidual: number }) =>
    ({ placement, maxDisplacement, requiresCalibration: true, reviewReason, ...diagnostics });
  if (!isValidPlacement(placement) || !points.length || !Number.isFinite(maxDisplacement + instance.rms)
    || instance.rms > PHOTO_ALIGNMENT_REVIEW_MM || maxDisplacement > PHOTO_ALIGNMENT_REVIEW_MM) return reject('geometry');
  if (instance.ambiguous) return reject('ambiguous');
  if (!evidence) {
    if (instance.total < 3 || instance.inliers / instance.total < MIN_MATCH_SHARE) return reject('coverage');
    if (maxDisplacement + instance.rms > PHOTO_ALIGNMENT_REVIEW_MM) return reject('residual');
    return { placement, maxDisplacement, requiresCalibration: false };
  }
  const total = evidence.features.length;
  const supportNeeded = Math.max(Math.min(total, 6), Math.ceil(total * MIN_SUPPORTED_SHARE));
  if (total !== instance.total || total < 3 || instance.blobs.length < supportNeeded) return reject('coverage');
  const pairs = photoCorrespondences(instance, evidence, free);
  if (pairs.length < supportNeeded) return reject('coverage');

  const atOrigin = { ...placement, x: 0, y: 0 };
  const offsets = pairs.map(({ feature, blob }) => {
    const [x, y] = boardPointInPhoto(atOrigin, side, [feature.x, feature.y]);
    return { feature, x: blob.x - x, y: blob.y - y };
  });
  const mx = median(offsets.map(p => p.x)), my = median(offsets.map(p => p.y));
  // Use the robust median to reject isolated centroid errors, then average
  // agreeing, distinct openings for the practical printable offset.
  const support = offsets.filter(p => Math.hypot(p.x - mx, p.y - my) <= PHOTO_ALIGNMENT_REVIEW_MM);
  if (support.length < supportNeeded || support.length < pairs.length * .85
    || !spansInBothAxes(points, support.map(p => p.feature))) return reject('coverage');
  const n = support.length;
  const x = support.reduce((sum, p) => sum + p.x, 0) / n;
  const y = support.reduce((sum, p) => sum + p.y, 0) / n;
  const refined: BoardPlacement = { ...placement, x: roundOffset(x), y: roundOffset(j.stencilFlipped ? -y : y) };
  const [px, py] = boardPointInPhoto(refined, side, [0, 0]);
  const rmsResidual = Math.sqrt(support.reduce((sum, p) => sum + (p.x - px) ** 2 + (p.y - py) ** 2, 0) / n);
  const diagnostics = { matchedOpenings: n, rmsResidual };
  const refinedDeviation = maxDifference(points, free, p => boardPointInPhoto(refined, side, p));
  if (!isValidPlacement(refined) || refinedDeviation > PHOTO_ALIGNMENT_REVIEW_MM) return reject('geometry', diagnostics);
  if (rmsResidual > MAX_PRINTABLE_RMS || refinedDeviation + rmsResidual > PHOTO_ALIGNMENT_REVIEW_MM) return reject('residual', diagnostics);
  return { placement: refined, maxDisplacement: refinedDeviation, requiresCalibration: false, ...diagnostics };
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

/** With a different photo basis, a previous peer's offsets may be useful as
 * a draft, but they no longer confirm its position relative to this photo. */
export function photoPlacementApplication(current: StencilPlacementPlans, changes: StencilPlacementPlans, keepPeerConfirmed: boolean) {
  const plans = resolvePhotoPlans(keepPeerConfirmed ? current : emptyPlacementPlans(), changes);
  if (!plans) return null;
  const review = keepPeerConfirmed ? emptyPlacementPlans() : {
    top: isValidPlacement(changes.top) ? null : current.top,
    bottom: isValidPlacement(changes.bottom) ? null : current.bottom,
  };
  return { plans, review };
}

/** Applying one side keeps a peer from the same coordinate frame. */
export function resolvePhotoPlans(current: StencilPlacementPlans, changes: StencilPlacementPlans): StencilPlacementPlans | null {
  if (!isValidPlacement(changes.top) && !isValidPlacement(changes.bottom)) return null;
  return { top: isValidPlacement(changes.top) ? changes.top : current.top,
    bottom: isValidPlacement(changes.bottom) ? changes.bottom : current.bottom };
}
