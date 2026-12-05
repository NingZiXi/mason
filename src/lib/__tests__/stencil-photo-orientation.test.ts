import { describe, expect, it } from 'vitest';
import { boardPointInPhoto } from '../stencil-align/calibration';
import { fitPhotoFacing, suggestedPhotoFacing, photoFacingApplication } from '../stencil-align/photo-orientation';
import type { BoardPlacement } from '../stencil-placement';

const pose = (x: number, y: number, flipped = false): BoardPlacement => ({ x, y, quarter: 1, ...(flipped ? { stencilFlipped: true } : {}) });
const candidate = (placement: BoardPlacement, requiresCalibration: boolean) => ({ placement, requiresCalibration });

describe('the orientation of a physical stencil photo', () => {
  it('defaults to the facing that accounts for the strongest matching faces', () => {
    const front = candidate(pose(-22, 3), false);
    const back = candidate(pose(22, -3, true), true);
    expect(suggestedPhotoFacing({ top: [front], bottom: [back] })).toBe(false);
    expect(suggestedPhotoFacing({ top: [], bottom: [back] })).toBe(true);
    expect(suggestedPhotoFacing({ top: [], bottom: [] })).toBeNull();
  });

  it('keeps the edited board centre under the cursor, and changing back restores the draft', () => {
    const original = pose(12, 6);
    const turned = fitPhotoFacing(original, true);
    expect(turned).toMatchObject({ x: 12, y: -6, stencilFlipped: true });
    expect(boardPointInPhoto(turned, 'top', [0, 0])).toEqual(boardPointInPhoto(original, 'top', [0, 0]));
    expect(boardPointInPhoto(turned, 'top', [1, 2])).not.toEqual(boardPointInPhoto(original, 'top', [1, 2]));
    expect(fitPhotoFacing(turned, false)).toMatchObject(original);
  });

  it('never applies an opposite-facing auto match', () => {
    const top = pose(-22, 3), bottom = pose(22, -3, true);
    expect(photoFacingApplication({ top: null, bottom: null }, { top: null, bottom }, false, true, [])).toBeNull();
    expect(photoFacingApplication({ top: null, bottom: null }, { top, bottom }, false, true, [])?.plans)
      .toEqual({ top, bottom: null });
  });

  it('retains a saved peer only for the same photo and facing in shared mode', () => {
    const top = pose(-22, 3), savedBack = pose(22, 4), changes = { top, bottom: null };
    expect(photoFacingApplication({ top: null, bottom: savedBack }, changes, false, true, ['bottom'])).toEqual({
      plans: { top, bottom: savedBack }, review: { top: null, bottom: null },
    });
    const flippedTop = fitPhotoFacing(top, true);
    const changed = photoFacingApplication({ top, bottom: savedBack }, { top: flippedTop, bottom: null }, true, true, ['top', 'bottom'])!;
    expect(changed.plans).toEqual({ top: flippedTop, bottom: null });
    expect(boardPointInPhoto(changed.review.bottom!, 'bottom', [0, 0])).toEqual(boardPointInPhoto(savedBack, 'bottom', [0, 0]));
    expect(changed.review.bottom?.stencilFlipped).toBe(true);
    expect(photoFacingApplication({ top: null, bottom: savedBack }, changes, false, true, ['top'])?.plans.bottom).toBeNull();
    // Separate sheets keep previous placements, even if their photos/orientations differ.
    expect(photoFacingApplication({ top, bottom: savedBack }, { top: flippedTop, bottom: null }, true, false, [])?.plans.bottom).toBe(savedBack);
  });
});
