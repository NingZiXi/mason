import { describe, expect, it } from 'vitest';
import type { BoardInstance } from '../stencil-align/match';
import {
  assessAutoPlacement, boardPointInPhoto, calibrationSeed, flipPhotoPlacement, photoCalibrationMap,
  placePhotoCenter, resolvePhotoPlans, rotatePhotoPlacement,
} from '../stencil-align/calibration';
import type { Quad } from '../stencil-align/quad';
import type { BoardPlacement } from '../stencil-placement';

function instance(overrides: Partial<BoardInstance> = {}): BoardInstance {
  return { x: -4, y: 21, rotation: 0, scale: 1, mirrored: false,
    inliers: 10, total: 10, rms: .04, blobs: [], ...overrides };
}

describe('stencil photo calibration', () => {
  it('renders a real bottom tray on the opposite photographed face', () => {
    const { placement, requiresCalibration } = assessAutoPlacement(instance(), 'bottom', [[3, 5]]);
    expect(requiresCalibration).toBe(false);
    expect(placement).toEqual({ x: -4, y: -21, quarter: 0, stencilFlipped: true });
    expect(boardPointInPhoto(placement, 'bottom', [3, 5])).toEqual([-1, 26]);
  });

  it('requires manual review for a sub-two-degree fit that moves a distant pad by a millimetre', () => {
    const fitted = instance({ rotation: 1.9 * Math.PI / 180 });
    const { placement, maxDisplacement, requiresCalibration } = assessAutoPlacement(fitted, 'top', [[0, 0], [30, 0]]);
    expect(placement.quarter).toBe(0);
    expect(maxDisplacement).toBeCloseTo(.995, 3);
    expect(requiresCalibration).toBe(true);
    expect(boardPointInPhoto(placement, 'top', [30, 0])).toEqual([26, 21]);
  });

  it('requires review of a fit that drops a significant portion of the openings even when it snaps exactly', () => {
    expect(assessAutoPlacement(instance({ inliers: 6 }), 'top', [[10, 10]]).requiresCalibration).toBe(true);
    expect(assessAutoPlacement(instance({ rms: 0.31 }), 'top', [[10, 10]]).requiresCalibration).toBe(true);
    expect(assessAutoPlacement(instance({ scale: 1.025 }), 'top', [[20, 10]]).requiresCalibration).toBe(true);
  });

  it('projects the four corners and inverts perspective for precise dragging', () => {
    const quad: Quad = [[100, 40], [550, 60], [600, 405], [65, 390]];
    const map = photoCalibrationMap(quad, 100, 70)!;
    expect(map.photoToSheet(quad[1])[0]).toBeCloseTo(50);
    expect(map.photoToSheet(quad[1])[1]).toBeCloseTo(35);
    const roundTrip = map.photoToSheet(map.sheetToPhoto([-10, 12]));
    expect(roundTrip[0]).toBeCloseTo(-10);
    expect(roundTrip[1]).toBeCloseTo(12);
    expect(photoCalibrationMap([[0, 0], [3, 0], [3, 0], [0, 3]], 100, 100)).toBeNull();
    expect(photoCalibrationMap([[0, 0], [3, 3], [3, 0], [0, 3]], 100, 100)).toBeNull();
  });

  it('rotates and flips around the photo center rather than shifting to another opening cluster', () => {
    const initial: BoardPlacement = { x: -5, y: -20, quarter: 0 };
    const flipped = flipPhotoPlacement(initial);
    for (const p of [flipped, rotatePhotoPlacement(flipped), rotatePhotoPlacement(initial)]) {
      expect(boardPointInPhoto(p, 'top', [0, 0])).toEqual([-5, -20]);
    }
    const dragged = placePhotoCenter(rotatePhotoPlacement(flipped), [3.266, -18.112]);
    expect(boardPointInPhoto(dragged, 'top', [0, 0])).toEqual([3.27, -18.11]);
    expect(boardPointInPhoto(dragged, 'top', [2, 4])).toEqual([7.27, -16.11]);
  });

  it('offers an opposite-region starting point without confirming it', () => {
    const already = { x: 0, y: -22, quarter: 2, stencilFlipped: true } as const;
    const seed = calibrationSeed(already, 100, 100, 50, 24);
    expect(boardPointInPhoto(seed, 'top', [0, 0])).toEqual([0, -22]);
    const current = { top: null, bottom: already };
    expect(resolvePhotoPlans(current, { top: null, bottom: null })).toBeNull();
    expect(resolvePhotoPlans(current, { top: seed, bottom: null })).toEqual({ top: seed, bottom: already });
    expect(resolvePhotoPlans(current, { top: { ...seed, x: Infinity }, bottom: null })).toBeNull();
  });
});
