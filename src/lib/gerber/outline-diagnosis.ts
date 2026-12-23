import type { OutlinePoint } from './outline-repair';

type Path = OutlinePoint[];
/** A gap that was closed for the user. Coordinates share the outline's origin. */
export interface OutlineRepair { at: OutlinePoint; gap: number }

/** What was drawn, and where it fails to form a contour. */
export interface OutlineDiagnosis {
  strokes: Path[];
  /** Loose ends, with the distance to the nearest other loose end. */
  breaks: Array<{ at: OutlinePoint; gap: number | null }>;
  /** Places where more than two edges meet, so the boundary is ambiguous. */
  branches: OutlinePoint[];
}

const TOUCH_MM = 0.001;
const MAX_ENDS = 200;

function distanceToPath([x, y]: OutlinePoint, path: Path): number {
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    const [ax, ay] = path[i - 1], dx = path[i][0] - ax, dy = path[i][1] - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

export function diagnoseOutline(strokes: Path[], open: Path[]): OutlineDiagnosis {
  const drawn = strokes.filter(path => path.length > 1 && path.some(([x, y]) => x !== path[0][0] || y !== path[0][1]));
  const loose: OutlinePoint[] = [], branches: OutlinePoint[] = [];
  const known = (list: OutlinePoint[], [x, y]: OutlinePoint) => list.some(p => Math.hypot(p[0] - x, p[1] - y) <= TOUCH_MM);
  for (const path of open.slice(0, MAX_ENDS / 2)) {
    for (const end of [path[0], path[path.length - 1]]) {
      const touching = open.some(other => other !== path && distanceToPath(end, other) <= TOUCH_MM);
      const list = touching ? branches : loose;
      if (!known(list, end)) list.push(end);
    }
  }
  const breaks = loose.map((at, i) => {
    let gap = Infinity;
    loose.forEach((other, j) => { if (i !== j) gap = Math.min(gap, Math.hypot(other[0] - at[0], other[1] - at[1])); });
    return { at, gap: Number.isFinite(gap) ? gap : null };
  });
  return { strokes: drawn, breaks, branches };
}
