import { emptyPlacementPlans, STENCIL_SIDES, type BoardPlacement, type StencilPlacementPlans } from '../stencil-placement';
import { flipPhotoPlacement, photoPlacementApplication } from './calibration';

type Evidence = { placement: BoardPlacement; requiresCalibration: boolean };
export const hasPhotoFacing = (p: BoardPlacement | null, flipped: boolean): p is BoardPlacement =>
  p !== null && !!p.stencilFlipped === flipped;

/** Changing how the steel sheet is mounted can mirror a draft in the photo,
 * but it does not move its centre or validate the mirrored aperture pattern. */
export function fitPhotoFacing(placement: BoardPlacement, flipped: boolean): BoardPlacement {
  return !!placement.stencilFlipped === flipped ? placement : flipPhotoPlacement(placement);
}

export function suggestedPhotoFacing(candidates: Record<keyof StencilPlacementPlans, readonly Evidence[]>): boolean | null {
  // Prefer a facing supported on both faces. A usable fit on one side is
  // stronger evidence than several uncertain matches on another side.
  const score = (flipped: boolean) => STENCIL_SIDES.reduce((total, side) => {
    const compatible = candidates[side].filter(candidate => hasPhotoFacing(candidate.placement, flipped));
    return total + (compatible.some(candidate => !candidate.requiresCalibration) ? 3 : compatible.length ? 1 : 0);
  }, 0);
  const up = score(false), down = score(true);
  return up || down ? down > up : null;
}

/** Only the selected mounting orientation describes this photo's new changes.
 * For a shared sheet, an earlier peer is confirmed only in the same photo basis
 * and facing. Otherwise preserve its offset as a draft to review later. */
export function photoFacingApplication(current: StencilPlacementPlans, changes: StencilPlacementPlans, flipped: boolean,
  shared: boolean, registeredSides: readonly (keyof StencilPlacementPlans)[]) {
  const matching = (p: BoardPlacement | null) => hasPhotoFacing(p, flipped) ? p : null;
  const accepted = { top: matching(changes.top), bottom: matching(changes.bottom) };
  if (!shared) return photoPlacementApplication(current, accepted, true);
  const eligible = emptyPlacementPlans();
  for (const side of registeredSides) eligible[side] = matching(current[side]);
  const applied = photoPlacementApplication(eligible, accepted, true);
  if (!applied) return null;
  const draft = (side: keyof StencilPlacementPlans) => !applied.plans[side] && current[side]
    ? fitPhotoFacing(current[side], flipped) : null;
  return { plans: applied.plans, review: { top: draft('top'), bottom: draft('bottom') } };
}
