import { describe, expect, it } from 'vitest';
import { findBoardInstances, type BoardInstance, type PadFeature, type StencilBlob } from '../stencil-align/match';
import {
  assessAutoPlacement, boardPointInPhoto, calibrationSeed, flipPhotoPlacement, photoCalibrationMap,
  placePhotoCenter, photoPlacementApplication, resolvePhotoPlans, rotatePhotoPlacement,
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

  it('requires the other pocket to be confirmed again only when the photo basis changes', () => {
    const front = { x: 0, y: 21, quarter: 2, stencilFlipped: true } as const;
    const back = { x: 0, y: -22, quarter: 2, stencilFlipped: true } as const;
    const edited = { ...front, x: 1 };
    const existing = { top: front, bottom: back };
    const changes = { top: edited, bottom: null };
    expect(photoPlacementApplication(existing, changes, true)).toEqual({
      plans: { top: edited, bottom: back }, review: { top: null, bottom: null },
    });
    expect(photoPlacementApplication(existing, changes, false)).toEqual({
      plans: { top: edited, bottom: null }, review: { top: null, bottom: back },
    });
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

function photographedMatch(options: { count?: number; angle?: number; scale?: number; narrow?: boolean; wrongSize?: boolean } = {}) {
  const { count = 70, angle = -.001, scale = 1.003, narrow, wrongSize } = options;
  const features: PadFeature[] = Array.from({ length: 95 }, (_, i) => ({
    x: (i % 10) * 3.1 - 13 + Math.floor(i / 10) * .03, y: Math.floor(i / 10) * 2.4 - 10 + i % 10 * .02,
    area: .9, width: .9, height: 1,
  }));
  const candidates = (narrow ? features.slice().sort((a, b) => a.y - b.y)
    : features.slice().sort((a, b) => ((features.indexOf(a) * 53) % 95) - ((features.indexOf(b) * 53) % 95))).slice(0, count);
  const trueX = -22.29, trueY = -.08;
  const blobs: StencilBlob[] = candidates.map((f, i) => ({
    x: trueX + scale * (Math.cos(angle) * f.x - Math.sin(angle) * f.y) + ((i % 5) - 2) * .014,
    y: trueY + scale * (Math.sin(angle) * f.x + Math.cos(angle) * f.y) - ((i % 3) - 1) * .025,
    area: wrongSize ? 40 : f.area, width: wrongSize ? 5 : f.width, height: wrongSize ? 8 : f.height,
  }));
  const estimate = instance({ x: trueX + (Math.abs(angle) < .01 ? .064 : 0), y: trueY - .036,
    rotation: angle, scale, total: features.length, inliers: blobs.length,
    blobs: blobs.map((_, index) => index) });
  return { estimate, points: features.map(p => [p.x, p.y] as const), evidence: { features, blobs }, trueX, trueY };
}

describe('evidence-based printable photo placement', () => {
  it('automatically confirms 70/95 low-error, distributed openings and refines translation before rounding', () => {
    const { estimate, points, evidence, trueX, trueY } = photographedMatch();
    const fit = assessAutoPlacement(estimate, 'top', points, evidence);
    expect(fit.requiresCalibration).toBe(false);
    expect(fit.placement.x).toBeCloseTo(trueX, 1);
    expect(fit.placement.y).toBeCloseTo(trueY, 1);
    expect(fit.matchedOpenings).toBe(70);
    expect(fit.rmsResidual).toBeLessThan(.08);
  });

  it.each([{ angle: .035 }, { scale: 1.045 }, { count: 36 }, { wrongSize: true }])(
    'requires calibration for non-printable or unsound evidence %j', options => {
      const { estimate, points, evidence } = photographedMatch(options);
      expect(assessAutoPlacement(estimate, 'top', points, evidence).requiresCalibration).toBe(true);
    },
  );

  it('does not resolve a false 70/95 hypothesis whose matches do not cover the PCB', () => {
    const { estimate, points, evidence } = photographedMatch({ narrow: true });
    // Compress the useful pad cluster to one edge while keeping the rest of
    // the board apertures far from it and preserving the coherent match count.
    const source = evidence.features.slice(0, 70);
    const features = evidence.features.map((pad, i) => ({ ...pad, y: i < 70 ? pad.y / 10 : pad.y + 9 }));
    const blobs = evidence.blobs.map((blob, i) => ({ ...blob, y: blob.y - .9 * source[i].y }));
    expect(assessAutoPlacement(estimate, 'top', points, { features, blobs }).requiresCalibration).toBe(true);
  });

  it('does not accept unrelated blobs that were not claimed for this copy', () => {
    const { estimate, points, evidence } = photographedMatch();
    const other = evidence.blobs.map(blob => ({ ...blob, x: blob.x + 5 }));
    const pretend = { ...estimate, blobs: other.map((_, i) => i + evidence.blobs.length) };
    expect(assessAutoPlacement(pretend, 'top', points, { ...evidence, blobs: [...evidence.blobs, ...other] }).requiresCalibration).toBe(true);
  });
});

function repeatedOpeningField(pitch: number) {
  const features: PadFeature[] = Array.from({ length: 15 * 7 }, (_, i) => ({
    x: (i % 15) * pitch, y: Math.floor(i / 15) * pitch, width: .6, height: .4, area: .24,
  }));
  return { features, points: features.map(p => [p.x, p.y] as const) };
}

describe('ambiguous aperture copies', () => {
  it.each([1.25, .65])('does not silently confirm a periodic %s mm grid when an edge of the pattern is missing', pitch => {
    const { features, points } = repeatedOpeningField(pitch);
    const blobs = features.filter(f => f.x > pitch * 1.01 && f.x < pitch * 12.1)
      .map(f => ({ ...f, x: f.x - 22.25 }));
    const [candidate] = findBoardInstances(features, blobs, { orientations: [{ quarter: 0, mirrored: false }] });
    expect(candidate.inliers).toBe(77);
    expect(candidate.rms).toBeLessThan(.001);
    expect(assessAutoPlacement(candidate, 'top', points, { features, blobs })).toMatchObject({
      reviewReason: 'ambiguous', requiresCalibration: true,
    });
  });

  it('keeps a dense, partially visible .35 mm pattern uncertain even if coarse voting loses the alternate', () => {
    const { features, points } = repeatedOpeningField(.35);
    const fine = features.map(p => ({ ...p, width: .168, height: .14, area: .02352 }));
    const blobs = fine.filter(p => p.x > .35 * 1.01 && p.x < .35 * 12.1).map(p => ({ ...p, x: p.x - 22.25 }));
    const [candidate] = findBoardInstances(fine, blobs);
    expect(candidate).toBeDefined();
    expect(assessAutoPlacement(candidate, 'top', points, { features: fine, blobs })).toMatchObject({
      reviewReason: 'ambiguous', requiresCalibration: true,
    });
  });

  it('does not confuse well separated, distinguishable copies with local ambiguity', () => {
    const features: PadFeature[] = Array.from({ length: 28 }, (_, i) => ({
      x: (i % 7) * 3.05 + Math.floor(i / 7) * .41, y: Math.floor(i / 7) * 4 + i % 7 * .17,
      width: 0.9 + i % 5 * .2, height: .5 + i % 3 * .11, area: 1.05 + i % 11 * .35,
    }));
    const blobs = [-23, 17].flatMap(x => features.map(f => ({ ...f, x: f.x + x })));
    const candidates = findBoardInstances(features, blobs);
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      expect(candidate.ambiguous).toBeUndefined();
      expect(assessAutoPlacement(candidate, 'top', features.map(f => [f.x, f.y]), { features, blobs }).requiresCalibration).toBe(false);
    }
  });
});
