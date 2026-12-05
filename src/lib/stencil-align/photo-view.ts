import type { QuarterTurn } from '../stencil-placement';
import type { Vec2 } from './homography';

type QuarterDirection = -1 | 1;
export function turnPhotoView(quarter: QuarterTurn, direction: QuarterDirection): QuarterTurn {
  return ((quarter + direction + 4) % 4) as QuarterTurn;
}

/** A view rotation in pixels. Sheet coordinates and the raw photo never change. */
export function photoView(width: number, height: number, quarter: QuarterTurn) {
  const [a, b, c, d, tx, ty] = [
    [1, 0, 0, 1, 0, 0], [0, 1, -1, 0, height, 0],
    [-1, 0, 0, -1, width, height], [0, -1, 1, 0, 0, width],
  ][quarter];
  const viewBox = quarter % 2 === 0 ? `0 0 ${width} ${height}` : `0 0 ${height} ${width}`;
  return {
    viewBox,
    transform: `matrix(${a} ${b} ${c} ${d} ${tx} ${ty})`,
    toView: ([x, y]: Vec2): Vec2 => [a * x + c * y + tx, b * x + d * y + ty],
    toPhoto: ([x, y]: Vec2): Vec2 => [d * (x - tx) - c * (y - ty), -b * (x - tx) + a * (y - ty)],
    // Buttons/arrow keys are view-relative but still move an exact distance
    // in millimetres. Convert the nudge direction into the sheet's y-up axes.
    nudge: ([x, y]: Vec2, [dx, dy]: Vec2): Vec2 => [x + d * dx + c * dy, y + b * dx + a * dy],
  };
}
