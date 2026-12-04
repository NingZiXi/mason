import { OUTLINE_EPS_MM, type OutlinePoint } from './outline-repair';

type Path = OutlinePoint[];
// Changed edge index -> original endpoints, or null for an inserted bridge.
export type OutlineSeams = Map<number, [OutlinePoint, OutlinePoint] | null>;

interface Segment {
  a: OutlinePoint;
  b: OutlinePoint;
  dx: number;
  dy: number;
  length: number;
}
interface Edge extends Segment {
  path: Path;
  index: number;
  repair: boolean;
  open: boolean;
  before?: Segment | null;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

const EPS = OUTLINE_EPS_MM;
const MAX_REPAIR_COMPARISONS = 1_000_000;
function segment(a: OutlinePoint, b: OutlinePoint): Segment {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  return { a, b, dx, dy, length: Math.hypot(dx, dy) };
}

const side = (edge: Segment, point: OutlinePoint) => {
  const d = edge.dx * (point[1] - edge.a[1]) - edge.dy * (point[0] - edge.a[0]);
  return d > EPS * edge.length ? 1 : d < -EPS * edge.length ? -1 : 0;
};

function overlap(a: Edge, b: Edge) {
  if (a.maxY + EPS < b.minY || b.maxY + EPS < a.minY) return false;
  const adjacent = a.path === b.path && (
    Math.abs(a.index - b.index) === 1 || Math.abs(a.index - b.index) === a.path.length - 2
  );
  if (adjacent) {
    // Consecutive edges have one common vertex, but cannot double back on it.
    return a.dx * b.dx + a.dy * b.dy < 0 && side(a, b.a) === 0 && side(a, b.b) === 0;
  }
  return side(a, b.a) * side(a, b.b) <= 0 && side(b, a.a) * side(b, a.b) <= 0;
}

function properlyCross(a: Segment, b: Segment) {
  return side(a, b.a) * side(a, b.b) < 0 && side(b, a.a) * side(b, a.b) < 0;
}

/** Only inferred rings are rejected. Exact contours keep their existing semantics. */
export function conflictingOutlineRepairs(known: Path[], repairs: Map<Path, OutlineSeams>, unfinished: Path[]): Set<Path> {
  const invalid = new Set<Path>();
  if (!repairs.size) return invalid;
  const edges: Edge[] = [];
  function addPath(path: Path, open: boolean, seams?: OutlineSeams) {
    let twiceArea = 0;
    const [ox, oy] = path[0];
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const edge = segment(a, b);
      if (seams) twiceArea += (a[0] - ox) * (b[1] - oy) - (a[1] - oy) * (b[0] - ox);
      if (edge.length <= EPS) continue;
      const before = seams?.get(i - 1);
      edges.push({ ...edge, path, repair: !!seams, open, index: i - 1,
        before: before ? segment(...before) : before,
        minX: Math.min(a[0], b[0]), maxX: Math.max(a[0], b[0]),
        minY: Math.min(a[1], b[1]), maxY: Math.max(a[1], b[1]) });
    }
    if (seams && Math.abs(twiceArea) <= 2e-6) invalid.add(path);
  }
  known.forEach(path => addPath(path, false));
  repairs.forEach((seams, path) => addPath(path, false, seams));
  unfinished.forEach(path => addPath(path, true));

  // Maintain separate active sets so authored edges never scan other authored
  // edges. Expire intervals independently, even when no comparison is needed.
  edges.sort((a, b) => a.minX - b.minX);
  const byEnd = [...edges].sort((a, b) => a.maxX - b.maxX);
  const activeKnown = new Set<Edge>(), activeRepairs = new Set<Edge>();
  const activeSeams = new Set<Edge>(), activeOpen = new Set<Edge>();
  let expired = 0, comparisons = 0;
  const activeSet = (edge: Edge) => edge.open ? activeOpen : edge.repair ? activeRepairs : activeKnown;
  function compare(edge: Edge, active: Set<Edge>, check: (edge: Edge, other: Edge) => void) {
    for (const other of active) {
      if (++comparisons > MAX_REPAIR_COMPARISONS) return false;
      check(edge, other);
    }
    return true;
  }
  function checkRings(edge: Edge, other: Edge) {
    if (!overlap(edge, other)) return;
    if (edge.repair) invalid.add(edge.path);
    if (other.repair) invalid.add(other.path);
  }
  function checkSeam(seam: Edge, stroke: Edge) {
    // Reject only a new proper crossing caused by stitching. The same crossing
    // on the original segment, or contact at an endpoint, is not a new crossing.
    if (seam.maxY < stroke.minY || stroke.maxY < seam.minY) return;
    if (properlyCross(seam, stroke) && (!seam.before || !properlyCross(seam.before, stroke))) {
      invalid.add(seam.path);
    }
  }
  const checkStroke = (stroke: Edge, seam: Edge) => checkSeam(seam, stroke);
  for (const edge of edges) {
    while (expired < byEnd.length && byEnd[expired].maxX + EPS < edge.minX) {
      const old = byEnd[expired++];
      activeSet(old).delete(old);
      if (old.before !== undefined) activeSeams.delete(old);
    }
    const checked = edge.open ? compare(edge, activeSeams, checkStroke)
      : compare(edge, activeRepairs, checkRings) && (!edge.repair || compare(edge, activeKnown, checkRings)) &&
        (edge.before === undefined || compare(edge, activeOpen, checkSeam));
    // If validation cannot finish, keep all repairs unverified and leave the
    // exact contours alone. A partial sweep must not certify a ring.
    if (!checked) return new Set(repairs.keys());
    activeSet(edge).add(edge);
    if (edge.before !== undefined) activeSeams.add(edge);
  }
  return invalid;
}

interface Bounds { x0: number; x1: number; y0: number; y1: number }

/** Evidence that a closed ring is a cutout inside a fragmented perimeter. */
export function fragmentedPerimeterFinder(strokes: Path[]) {
  const extent: Bounds = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  for (const path of strokes) for (const [x, y] of path) {
    extent.x0 = Math.min(extent.x0, x); extent.x1 = Math.max(extent.x1, x);
    extent.y0 = Math.min(extent.y0, y); extent.y1 = Math.max(extent.y1, y);
  }
  return (inner: Bounds): Bounds | undefined => {
    // A cheap bound rejects distant boards. It is never evidence by itself.
    if (extent.x0 >= inner.x0 || extent.x1 <= inner.x1 || extent.y0 >= inner.y0 || extent.y1 <= inner.y1) return;

    // Require actual strokes to bracket the ring on four sides. Two sample rays
    // per side keep isolated tips and a shared bounding box from counting.
    const spans = [[inner.x0, inner.x1], [inner.y0, inner.y1]] as const;
    const evidence = Array<{ distance: number; a: OutlinePoint; b: OutlinePoint } | undefined>(4);
    for (const path of strokes) for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      for (const axis of [0, 1] as const) {
        const across = (1 - axis) as 0 | 1;
        const [lo, hi] = spans[axis], [start, end] = spans[across];
        const t0 = start + (end - start) / 4, t1 = end - (end - start) / 4;
        if (Math.min(a[across], b[across]) > t0 || Math.max(a[across], b[across]) < t1 ||
            Math.abs(b[across] - a[across]) <= EPS) continue;
        const along0 = a[axis] + (b[axis] - a[axis]) * (t0 - a[across]) / (b[across] - a[across]);
        const along1 = a[axis] + (b[axis] - a[axis]) * (t1 - a[across]) / (b[across] - a[across]);
        const before = lo - Math.max(along0, along1), after = Math.min(along0, along1) - hi;
        const distance = Math.max(before, after);
        if (distance <= EPS) continue;
        const side = axis * 2 + (after > before ? 1 : 0);
        if (!evidence[side] || distance < evidence[side]!.distance) evidence[side] = { distance, a, b };
      }
    }
    // Array slots are sparse, so count the four witnesses explicitly.
    const witnesses = evidence.filter(hit => hit !== undefined);
    if (witnesses.length !== 4) return;
    const points = witnesses.flatMap(({ a, b }) => [a, b]);
    const bounds = { x0: Math.min(...points.map(p => p[0])), x1: Math.max(...points.map(p => p[0])),
      y0: Math.min(...points.map(p => p[1])), y1: Math.max(...points.map(p => p[1])) };
    // Short scratches on four sides are not a perimeter. Require adjacent
    // witnesses to nearly meet; this distance is evidence, never a repair.
    const maxGap = Math.min(bounds.x1 - bounds.x0, bounds.y1 - bounds.y0) * 0.1;
    const gapTo = ([x, y]: OutlinePoint, edge: Segment) => {
      const px = x - edge.a[0], py = y - edge.a[1];
      const t = Math.max(0, Math.min(1, (px * edge.dx + py * edge.dy) / (edge.length ** 2)));
      return Math.hypot(px - t * edge.dx, py - t * edge.dy);
    };
    const edges = witnesses.map(({ a, b }) => segment(a, b));
    for (const eastWest of edges.slice(0, 2)) for (const northSouth of edges.slice(2)) {
      if (properlyCross(eastWest, northSouth)) continue;
      const gap = Math.min(gapTo(eastWest.a, northSouth), gapTo(eastWest.b, northSouth),
        gapTo(northSouth.a, eastWest), gapTo(northSouth.b, eastWest));
      if (gap > maxGap) return;
    }
    return bounds;
  };
}
