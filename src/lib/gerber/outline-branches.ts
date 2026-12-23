import { OUTLINE_EPS_MM, type OutlinePoint } from './outline-repair';
import type { OutlineSeams } from './outline-topology';

type Path = OutlinePoint[];
interface Node { point: OutlinePoint; edges: Set<Node>; stub: number; overlapped?: boolean }
interface Edge { a: Node; b: Node; minX: number; maxX: number; minY: number; maxY: number }
interface Segment extends Edge { cuts: Set<Node> }
interface Junction { edge: Edge; end: Node; point: OutlinePoint; along: number }

const EPS = OUTLINE_EPS_MM;
// Only bridge export-scale gaps in this fallback. Larger repairs still go
// through the tangent-aware stitcher and its crossing checks.
const SNAP_MM = 0.02;
const MAX_SEGMENTS = 20_000;
const MAX_COMPARISONS = 250_000;
const distance = (a: Node, b: Node) => Math.hypot(a.point[0] - b.point[0], a.point[1] - b.point[1]);
const key = ([x, y]: OutlinePoint) => `${Math.round(x / EPS)},${Math.round(y / EPS)}`;

function edgeBetween(a: Node, b: Node): Edge {
  return { a, b,
    minX: Math.min(a.point[0], b.point[0]), maxX: Math.max(a.point[0], b.point[0]),
    minY: Math.min(a.point[1], b.point[1]), maxY: Math.max(a.point[1], b.point[1]) };
}

function proposeNearJunction(end: Node, inner: Node, edge: Edge): Junction | undefined {
  if (edge.a === end || edge.b === end || edge.a === inner || edge.b === inner) return;
  const [x, y] = end.point, [ax, ay] = edge.a.point;
  const dx = x - inner.point[0], dy = y - inner.point[1];
  const ex = edge.b.point[0] - ax, ey = edge.b.point[1] - ay;
  const length = Math.hypot(dx, dy), edgeLength = Math.hypot(ex, ey);
  const cross = dx * ey - dy * ex;
  // Continue the authored edge along its own line; reject parallel runs and
  // shallow angles that could be close for reasons unrelated to a junction.
  if (Math.abs(cross) < 0.25 * length * edgeLength) return;
  const travel = ((ax - x) * ey - (ay - y) * ex) / cross * length;
  if (travel <= EPS || travel > Math.min(SNAP_MM, length / 2)) return;
  const fraction = ((ax - x) * dy - (ay - y) * dx) / cross;
  const along = fraction * edgeLength;
  if (along <= EPS || along >= edgeLength - EPS) return;
  return { edge, end, point: [ax + fraction * ex, ay + fraction * ey], along };
}

export interface RecoveredOutline {
  path: Path;
  /** Includes the short authored stubs that were pruned. */
  strokes: Set<Path>;
  seams: OutlineSeams;
}

/** Recover simple rings from unfinished strokes with real junctions or overlaps. */
export function recoverBranchedOutlines(strokes: Path[]): RecoveredOutline[] {
  const nodes = new Map<string, Node>();
  const segments: Segment[] = [];
  function node(point: OutlinePoint): Node {
    const id = key(point);
    const known = nodes.get(id);
    if (known) return known;
    const created: Node = { point, edges: new Set(), stub: 0 };
    nodes.set(id, created);
    return created;
  }
  function connect(a: Node, b: Node) {
    if (a === b || distance(a, b) <= EPS) return;
    if (a.edges.has(b)) a.overlapped = b.overlapped = true;
    a.edges.add(b);
    b.edges.add(a);
  }
  for (const stroke of strokes) {
    for (let i = 1; i < stroke.length; i++) {
      const a = node(stroke[i - 1]), b = node(stroke[i]);
      if (distance(a, b) <= EPS) continue;
      if (segments.length >= MAX_SEGMENTS) return [];
      segments.push({ ...edgeBetween(a, b), cuts: new Set([a, b]) });
    }
  }

  function cutAt(s: Segment, p: Node) {
    const [ax, ay] = s.a.point, [bx, by] = s.b.point, [x, y] = p.point;
    if (x < s.minX - EPS || x > s.maxX + EPS || y < s.minY - EPS || y > s.maxY + EPS) return;
    if (Math.abs((bx - ax) * (y - ay) - (by - ay) * (x - ax)) <= EPS * distance(s.a, s.b)) s.cuts.add(p);
  }
  function intersect(s: Segment, t: Segment) {
    // T junctions and collinear overlaps become shared nodes before deduping edges.
    cutAt(s, t.a); cutAt(s, t.b); cutAt(t, s.a); cutAt(t, s.b);
    const [ax, ay] = s.a.point, [bx, by] = s.b.point;
    const [cx, cy] = t.a.point, [dx, dy] = t.b.point;
    const ux = bx - ax, uy = by - ay, vx = dx - cx, vy = dy - cy;
    const denom = ux * vy - uy * vx;
    if (Math.abs(denom) <= EPS * Math.max(distance(s.a, s.b), distance(t.a, t.b))) return;
    const f = ((cx - ax) * vy - (cy - ay) * vx) / denom;
    const g = ((cx - ax) * uy - (cy - ay) * ux) / denom;
    const fs = EPS / distance(s.a, s.b), ft = EPS / distance(t.a, t.b);
    if (f <= fs || f >= 1 - fs || g <= ft || g >= 1 - ft) return;
    const cross = node([ax + f * ux, ay + f * uy]);
    s.cuts.add(cross);
    t.cuts.add(cross);
  }
  const active: Segment[] = [];
  let comparisons = 0;
  for (const s of segments.sort((a, b) => a.minX - b.minX)) {
    for (let i = active.length - 1; i >= 0; i--) {
      if (++comparisons > MAX_COMPARISONS) return [];
      const t = active[i];
      if (t.maxX + EPS < s.minX) {
        active[i] = active[active.length - 1];
        active.pop();
      } else if (t.minY <= s.maxY + EPS && s.minY <= t.maxY + EPS) intersect(s, t);
    }
    active.push(s);
  }
  for (const s of segments) {
    const cuts = [...s.cuts].sort((a, b) => distance(a, s.a) - distance(b, s.a));
    for (let i = 1; i < cuts.length; i++) connect(cuts[i - 1], cuts[i]);
  }

  // Preserve authored points (including arc samples). Only connect free ends
  // with a short segment when both ends agree on a single possible partner.
  const ends = [...nodes.values()].filter(n => n.edges.size === 1).sort((a, b) => a.point[0] - b.point[0]);
  const matches = new Map<Node, Node | null>();
  for (let i = 0; i < ends.length; i++) {
    const a = ends[i];
    for (let j = i + 1; j < ends.length && ends[j].point[0] - a.point[0] <= SNAP_MM; j++) {
      if (++comparisons > MAX_COMPARISONS) return [];
      const b = ends[j];
      // Two short tips from the same authored intersection are stubs, not a
      // missing seam. Rejoining them would create a spurious corner loop.
      if (a.edges.has(b) || a.edges.values().next().value === b.edges.values().next().value ||
          distance(a, b) > SNAP_MM) continue;
      matches.set(a, matches.has(a) ? null : b);
      matches.set(b, matches.has(b) ? null : a);
    }
  }
  // Inspect the actual graph edges after splitting and deduplicating overlaps.
  // A near T can only compete with free-end joins before any are committed.
  const edges: Edge[] = [];
  const seen = new Set<Node>();
  for (const a of nodes.values()) {
    for (const b of a.edges) if (!seen.has(b)) edges.push(edgeBetween(a, b));
    seen.add(a);
  }
  edges.sort((a, b) => a.minX - b.minX);
  const activeEdges = new Set<Edge>();
  const byEnd = [...edges].sort((a, b) => a.maxX - b.maxX);
  const tOptions = new Map<Node, Junction | null>();
  const byTarget = new Map<Edge, Junction[]>();
  let entered = 0, expired = 0;
  for (const end of ends) {
    const [x, y] = end.point;
    while (entered < edges.length && edges[entered].minX <= x + SNAP_MM) activeEdges.add(edges[entered++]);
    while (expired < byEnd.length && byEnd[expired].maxX < x - SNAP_MM) activeEdges.delete(byEnd[expired++]);
    const inner = end.edges.values().next().value!;
    for (const edge of activeEdges) {
      if (++comparisons > MAX_COMPARISONS) return [];
      if (y < edge.minY - SNAP_MM || y > edge.maxY + SNAP_MM) continue;
      const junction = proposeNearJunction(end, inner, edge);
      if (!junction) continue;
      tOptions.set(end, tOptions.has(end) ? null : junction);
      const targets = byTarget.get(edge);
      if (targets) targets.push(junction);
      else byTarget.set(edge, [junction]);
    }
  }

  const bridges = new Map<Node, Node>();
  function bridge(a: Node, b: Node) {
    connect(a, b);
    bridges.set(a, b);
    bridges.set(b, a);
  }
  for (const [edge, targets] of byTarget) {
    targets.sort((a, b) => a.along - b.along);
    let last = edge.a;
    for (const [i, candidate] of targets.entries()) {
      if (tOptions.get(candidate.end) !== candidate || matches.has(candidate.end)) continue;
      if ((i > 0 && candidate.along - targets[i - 1].along <= SNAP_MM) ||
          (i + 1 < targets.length && targets[i + 1].along - candidate.along <= SNAP_MM)) continue;
      const tip = node(candidate.point);
      if (tip.edges.size) continue; // Another authored junction occupies this point.
      connect(last, tip);
      bridge(candidate.end, tip);
      last = tip;
    }
    if (last !== edge.a) {
      edge.a.edges.delete(edge.b);
      edge.b.edges.delete(edge.a);
      connect(last, edge.b);
    }
  }
  // Edges drawn over each other collapse to a plain ring without any branch.
  const tangled = (n: Node) => n.edges.size > 2 || n.overlapped;
  if (![...nodes.values()].some(tangled)) return [];
  for (const [a, b] of matches) {
    if (b && matches.get(b) === a && !tOptions.has(a) && !tOptions.has(b)) bridge(a, b);
  }

  const visited = new Set<Node>();
  const recovered: RecoveredOutline[] = [];
  const recoveryByNode = new Map<Node, RecoveredOutline>();
  for (const first of nodes.values()) {
    if (visited.has(first) || !first.edges.size) continue;
    const component = [first];
    visited.add(first);
    for (const current of component) for (const next of current.edges) {
      if (visited.has(next)) continue;
      visited.add(next);
      component.push(next);
    }
    if (!component.some(tangled)) continue;
    const leaves = component.filter(n => n.edges.size === 1);
    for (const leaf of leaves) {
      const next = leaf.edges.values().next().value;
      if (!next) continue;
      next.stub = Math.max(next.stub, leaf.stub + distance(leaf, next));
      next.edges.delete(leaf);
      leaf.edges.delete(next);
      if (next.edges.size === 1) leaves.push(next);
    }
    const core = component.filter(n => n.edges.size > 0);
    if (core.length < 3 || core.some(n => n.edges.size !== 2)) continue;
    const start = core[0];
    const path = [start.point];
    const seams: OutlineSeams = new Map();
    let last: Node | undefined;
    let current = start;
    let perimeter = 0;
    do {
      const next = [...current.edges].find(n => n !== last)!;
      if (bridges.get(current) === next) seams.set(path.length - 1, null);
      perimeter += distance(current, next);
      path.push(next.point);
      last = current;
      current = next;
    } while (current !== start);
    // Do not treat a small loop with long unfinished geometry as a board.
    if (path.length !== core.length + 1 || core.some(n => n.stub > Math.min(2, perimeter * 0.05))) continue;
    const ring: RecoveredOutline = { path, seams, strokes: new Set() };
    recovered.push(ring);
    for (const n of component) recoveryByNode.set(n, ring);
  }
  for (const stroke of strokes) {
    const ring = recoveryByNode.get(node(stroke[0]));
    if (ring && stroke.every(p => recoveryByNode.get(node(p)) === ring)) ring.strokes.add(stroke);
  }
  return recovered;
}
