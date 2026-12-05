import { describe, expect, it } from 'vitest';
import { boardPointInPhoto, photoCalibrationMap, placePhotoCenter } from '../stencil-align/calibration';
import { photoView, turnPhotoView } from '../stencil-align/photo-view';
import type { Quad } from '../stencil-align/quad';
import type { BoardPlacement, QuarterTurn } from '../stencil-placement';

const photoWidth = 600, photoHeight = 420;
const corners: Quad = [[32, 50], [551, 37], [569, 392], [47, 375]];

function expectPoint(actual: [number, number], expected: [number, number]) {
  expect(actual[0]).toBeCloseTo(expected[0], 8);
  expect(actual[1]).toBeCloseTo(expected[1], 8);
}

describe('photo preview rotation', () => {
  it('rotates rectangle corners with no clipping and swaps viewport axes on an odd turn', () => {
    const right = photoView(photoWidth, photoHeight, turnPhotoView(0, 1));
    const left = photoView(photoWidth, photoHeight, turnPhotoView(0, -1));
    expect(right.viewBox).toBe('0 0 420 600');
    expect(left.viewBox).toBe('0 0 420 600');
    expect(right.toView([0, 0])).toEqual([420, 0]);
    expect(right.toView([600, 420])).toEqual([0, 600]);
    expect(left.toView([0, 0])).toEqual([0, 600]);
    expect(left.toView([600, 420])).toEqual([420, 0]);
    expect(photoView(photoWidth, photoHeight, 2).viewBox).toBe('0 0 600 420');
    expect(turnPhotoView(turnPhotoView(0, 1), -1)).toBe(0);
  });

  it.each([0, 1, 2, 3] as QuarterTurn[])('shares original corners, CAD positions and flip under rotation %s', quarter => {
    const view = photoView(photoWidth, photoHeight, quarter);
    for (const [width, height] of [[100, 70], [100, 100]]) {
      const map = photoCalibrationMap(corners, width, height)!;
      for (const corner of corners) expectPoint(view.toPhoto(view.toView(corner)), corner);
      const saved: BoardPlacement = { x: -4.5, y: 18.25, quarter: 2, stencilFlipped: true };
      const photoCenter = boardPointInPhoto(saved, 'bottom', [0, 0]);
      const target = view.toView(map.sheetToPhoto(photoCenter));
      const samePose = placePhotoCenter(saved, map.photoToSheet(view.toPhoto(target)));
      expect(samePose).toEqual(saved);
    }
  });

  it('moves right on screen after rotating the photo, without rotating the saved PCB', () => {
    const saved: BoardPlacement = { x: 5, y: -10, quarter: 0 };
    for (const [turns, expected] of [[0, [6, -10]], [1, [5, -9]], [2, [4, -10]], [3, [5, -11]]] as const) {
      const view = photoView(600, 420, turns);
      expectPoint(view.nudge([saved.x, saved.y], [1, 0]), [...expected]);
      expect(saved).toEqual({ x: 5, y: -10, quarter: 0 });
    }
  });
});
