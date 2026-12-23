import type { OutlinePoint } from './outline-repair';
import type { OutlineStroke } from './outline-stitching';

type Path = OutlinePoint[];
const SAME_END_MM = 0.002;
const SAME_SHAPE_MM = 0.005;

const near = (a: OutlinePoint, b: OutlinePoint, tolerance: number) =>
  Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance;

function measure(points: Path) {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  let left = length / 2, middle = points[0];
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i], step = Math.hypot(bx - ax, by - ay);
    if (step >= left) {
      const t = step ? left / step : 0;
      middle = [ax + (bx - ax) * t, ay + (by - ay) * t];
      break;
    }
    left -= step;
  }
  return { length, middle };
}

/** An edge drawn twice makes every junction look ambiguous. Keep one copy. */
export function dropRepeatedStrokes(strokes: OutlineStroke[]): OutlineStroke[] {
  const entries = strokes.map((stroke, index) => {
    const { points } = stroke;
    return { stroke, index, first: points[0], last: points[points.length - 1], ...measure(points) };
  }).filter(entry => entry.length > SAME_SHAPE_MM * 4).sort((a, b) => a.middle[0] - b.middle[0]);
  const repeated = new Set<OutlineStroke>();
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i];
    if (repeated.has(a.stroke)) continue;
    for (let j = i + 1; j < entries.length && entries[j].middle[0] - a.middle[0] <= SAME_SHAPE_MM; j++) {
      const b = entries[j];
      if (a.stroke.group !== b.stroke.group || !near(a.middle, b.middle, SAME_SHAPE_MM) || Math.abs(a.length - b.length) > SAME_SHAPE_MM) continue;
      if ((near(a.first, b.first, SAME_END_MM) && near(a.last, b.last, SAME_END_MM)) ||
          (near(a.first, b.last, SAME_END_MM) && near(a.last, b.first, SAME_END_MM))) repeated.add(b.stroke);
    }
  }
  return repeated.size ? strokes.filter(stroke => !repeated.has(stroke)) : strokes;
}

/** Drop copies of a contour, including the inner edge of an outline exported
 * as a thin filled band. Otherwise two copies look like a panel of two boards,
 * and a band looks like a board with one board-sized hole. */
export function dropRepeatedContours(contours: Path[], groups: Map<Path, object>): Path[] {
  const entries = contours.map(path => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, area = 0, perimeter = 0;
    path.forEach(([x, y], i) => {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      if (!i) return;
      const [px, py] = path[i - 1];
      area += (px - path[0][0]) * (y - path[0][1]) - (x - path[0][0]) * (py - path[0][1]);
      perimeter += Math.hypot(x - px, y - py);
    });
    return { path, x0, y0, x1, y1, area: Math.abs(area) / 2, perimeter };
  }).filter(entry => entry.area > 1e-6).sort((a, b) => a.x0 - b.x0);
  const repeated = new Set<Path>();
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i];
    // One percent of the size, so that neighbouring small holes stay apart.
    const tolerance = Math.min(0.3, Math.min(a.x1 - a.x0, a.y1 - a.y0) * 0.01);
    for (let j = i + 1; j < entries.length && !repeated.has(a.path) && entries[j].x0 - a.x0 <= tolerance; j++) {
      const b = entries[j];
      if (repeated.has(b.path) || groups.get(a.path) !== groups.get(b.path) || Math.abs(a.y0 - b.y0) > tolerance ||
          Math.abs(a.x1 - b.x1) > tolerance || Math.abs(a.y1 - b.y1) > tolerance ||
          Math.abs(a.area - b.area) > Math.max(a.perimeter, b.perimeter) * tolerance) continue;
      repeated.add(b.area > a.area + 1e-6 ? a.path : b.path);
    }
  }
  return repeated.size ? contours.filter(path => !repeated.has(path)) : contours;
}
