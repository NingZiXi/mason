import { describe, expect, it } from 'vitest';
import { extractOutline } from '../parser';
import { conflictingOutlineRepairs, type OutlineSeams } from '../outline-topology';
import issue11 from './fixtures/issue-11.gko?raw';

type Point = [number, number];
const header = '%FSLAX45Y45*%\n%MOMM*%\n';
const xy = ([x, y]: Point) => `X${Math.round(x * 1e5)}Y${Math.round(y * 1e5)}`;
const line = (...points: Point[]) => 'G01*\n' + points.map((p, i) => `${xy(p)}D0${i ? 1 : 2}*\n`).join('');
const arc = (from: Point, to: Point, i: number, j: number) =>
  `${xy(from)}D02*\nG03*\n${xy(to)}I${Math.round(i * 1e5)}J${Math.round(j * 1e5)}D01*\n`;

// Like issue #5: four independent lines, followed by the four corner arcs.
// The start of the bottom edge is 28 microns away from its matching arc.
const rounded = [
  line([50, 3], [50, 37]), line([47, 40], [3, 40]),
  line([0, 37], [0, 3]), line([3.028, 0], [47, 0]),
  arc([50, 37], [47, 40], -3, 0), arc([3, 40], [0, 37], 0, -3),
  arc([0, 3], [3, 0], 3, 0), arc([47, 0], [50, 3], 0, 3),
];

describe('stitching Gerber outline strokes', () => {
  it.each([0, 3])('retains all four corners and straight edges, starting with stroke %i', start => {
    const o = extractOutline(header + [...rounded.slice(start), ...rounded.slice(0, start)].join(''));
    expect(o.isPanel).toBe(false);
    expect(o.holes).toHaveLength(0);
    expect(o.points.length).toBeGreaterThan(4);
    expect(o.points[o.points.length - 1]).toEqual(o.points[0]);
    const longEdges = o.points.slice(1).map(([x, y], i) =>
      [Math.abs(x - o.points[i][0]), Math.abs(y - o.points[i][1])])
      .filter(([dx, dy]) => Math.max(dx, dy) > 1);
    expect(longEdges).toHaveLength(4);
    expect(longEdges.every(([dx, dy]) => Math.min(dx, dy) < 0.03)).toBe(true);
    for (const [cx, cy, sx, sy] of [[3, 3, -1, -1], [47, 3, 1, -1], [3, 37, -1, 1], [47, 37, 1, 1]]) {
      const x = cx + sx * 3 / Math.SQRT2, y = cy + sy * 3 / Math.SQRT2;
      expect(o.points.some(p => Math.hypot(p[0] - x, p[1] - y) < 0.08)).toBe(true);
    }
  });

  it('keeps adjacent segmented boards separate even when their endpoints are within tolerance', () => {
    const a = line([0, 0], [10, 0]) + line([10, 8], [0, 8], [0, 0]);
    const b = line([10.012, 0], [18, 0], [18, 8], [10.012, 8]);
    const hole = line([2, 2], [4, 2], [4, 4], [2, 4], [2, 2]);
    const o = extractOutline(header + a + b + line([10, 8], [10, 0]) + line([10.012, 8], [10.012, 0]) + hole);
    expect(o.boards?.map(b => [b.bbox.minX, b.bbox.maxX, b.holes.length])).toEqual([[0, 10, 1], [10.012, 18, 0]]);
  });

  it.each([0.02, 0.06])('leaves a %s mm gap open when two continuations are geometrically plausible', (gap) => {
    const edge = line([0, 0], [10, 0]);
    const perimeter = line([10 + gap, 0], [12, 0], [12, 8], [0, 8], [0, 0]);
    const branch = line([10.1, 0.04], [10.1, 1]);
    expect(extractOutline(header + edge + perimeter).points).not.toHaveLength(0);
    expect(extractOutline(header + edge + perimeter + branch).points).toHaveLength(0);
    expect(extractOutline(header + branch + perimeter + edge).points).toHaveLength(0);
  });

  it('rejects a uniquely joinable outline with a nonzero area and crossing edges', () => {
    const crossing = line([0, 0], [12, 10], [0, 10], [8, 0], [0.08, 0]);
    expect(extractOutline(header + crossing).points).toHaveLength(0);
  });

  it('keeps an exact slot when a repairable cutout would cross it', () => {
    const outer = [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]] satisfies Point[];
    const slot = [[8, 8], [12, 8], [12, 12], [8, 12], [8, 8]] satisfies Point[];
    const crossing = line([10, 6], [14, 6], [14, 10], [10, 10], [10, 6.08]);
    expect(extractOutline(header + line(...outer) + crossing).holes).toHaveLength(1);
    const result = extractOutline(header + line(...outer) + line(...slot) + crossing);
    expect(result.points).toEqual(outer);
    expect(result.holes).toEqual([slot]);
    expect(result.isPanel).toBe(false);
  });

  it('ignores repeated coordinates at an endpoint that must move', () => {
    const edge = line([0, 0], [10, 0], [10, 8], [0, 8], [0, 8]);
    const side = line([0, 8.1], [0, 8.1], [0, 0]);
    expect(extractOutline(header + edge + side).points).toEqual([[0, 0], [10, 0], [10, 8], [0, 8], [0, 0]]);
  });

  it('rejects a new crossing with an open stroke and keeps existing intersections', () => {
    const edge = line([0, 0], [10, 0]);
    const rest = line([10, 0.2], [10, 8], [0, 8], [0, 0]);
    const crossingAt = (y: number) => line([9.5, y], [12, y]);
    const rectangle = [[0, 0], [10, 0], [10, 8], [0, 8], [0, 0]] satisfies Point[];
    expect(extractOutline(header + edge + rest + crossingAt(0.1)).points).toHaveLength(0);
    expect(extractOutline(header + edge + rest + crossingAt(0.3)).points).toEqual(rectangle);
    expect(extractOutline(header + line(...rectangle) + crossingAt(0.1)).points).toEqual(rectangle);
  });

  it('repairs each step-repeat copy without competing with the adjacent copy', () => {
    const profile = line([0, 0], [10, 0]) + line([10, 0.08], [10, 8], [0, 8], [0, 0.08]);
    const result = extractOutline(header + '%SRX2Y1I10.1J0*%\n' + profile + '%SR*%\n');
    expect(result.isPanel).toBe(true);
    expect(result.boards?.map(board => [board.bbox.minX, board.bbox.maxX])).toEqual([[0, 10], [10.1, 20.1]]);
  });

  it('does not turn an open path into a board or an internal cutout', () => {
    const open = line([1, 1], [9, 1], [9, 9], [1, 9]);
    expect(extractOutline(header + open).points).toHaveLength(0);
    const inside = line([3, 3], [4, 3], [4, 4], [3, 4], [3, 3]);
    expect(extractOutline(header + open + inside).points).toHaveLength(0);
    const board = line([0, 0], [12, 0], [12, 12], [0, 12], [0, 0]);
    const slot = line([10, 2], [11, 2], [11, 3], [10, 3], [10, 2]);
    expect(extractOutline(header + board + open + slot).holes).toEqual([[[10, 2], [11, 2], [11, 3], [10, 3], [10, 2]]]);
  });
});


describe('recovery of Gerber profiles with overlapping strokes', () => {
  it('recovers issue #11 as one 100 × 50 mm board with all four edge slots', () => {
    const o = extractOutline(issue11);
    expect(o.points[o.points.length - 1]).toEqual(o.points[0]);
    expect(o.isPanel).toBe(false);
    expect(o.holes).toHaveLength(0);
    expect(o.bbox.maxX - o.bbox.minX).toBeCloseTo(100, 2);
    expect(o.bbox.maxY - o.bbox.minY).toBeCloseTo(50, 2);
    const area = Math.abs(o.points.slice(1).reduce((sum, [x, y], i) => {
      const [px, py] = o.points[i];
      return sum + px * y - py * x;
    }, 0) / 2);
    expect(area).toBeGreaterThan(4968);
    expect(area).toBeLessThan(4971);
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      expect(o.points.some(([x, y]) => sx * x > 47 && sx * x < 47.6 && sy * y > 21 && sy * y < 22)).toBe(true);
    }
  });

  it('nodes an endpoint onto the middle of another stroke and prunes short overlaps', () => {
    const o = extractOutline(header + [
      line([0, 0], [12, 0]), line([10, 0], [10, 10]), line([10, 10.001], [0, 10]),
      line([0, 10], [0, 0]), line([8, 0], [11, 0]), line([5, 0], [5, 0.5]),
    ].join(''));
    expect(o.bbox).toMatchObject({ minX: 0, maxX: 10, minY: 0, maxY: 10.001 });
    expect(o.points[o.points.length - 1]).toEqual(o.points[0]);
    expect(o.holes).toHaveLength(0);
  });

  it('rejects a connected network with competing closed paths', () => {
    const o = extractOutline(header + [
      line([0, 0], [10, 0]), line([10, 0], [10, 10]), line([10, 10], [0, 10]),
      line([0, 10], [0, 0]), line([0, 0], [10, 10]),
    ].join(''));
    expect(o.points).toEqual([]);
  });

  it('does not promote a small sub-loop with a long unclosed branch to the board outline', () => {
    const o = extractOutline(header + [
      line([0, 0], [10, 0]), line([10, 0], [10, 10]), line([10, 10], [0, 10]),
      line([0, 10], [0, 0]), line([0, 0], [-20, 0]),
    ].join(''));
    expect(o.points).toEqual([]);
  });

  it('does not replace a missing edge with a chord, even when the remaining edges branch', () => {
    const o = extractOutline(header + [
      line([0, 0], [12, 0]), line([10, 0], [10, 10]), line([10, 10], [0, 10]),
      line([0, 10], [0, 4]), line([5, 0], [5, 0.5]),
    ].join(''));
    expect(o.points).toEqual([]);
  });
});

const branchedRectangle = (x: number, y: number, width: number, height: number, stub = 0.1) => [
  line([x, y], [x + width, y]), line([x + width, y], [x + width, y + height]),
  line([x + width, y + height], [x, y + height]), line([x, y + height], [x, y]),
  line([x, y], [x - stub, y]),
].join('');

const fragmentedFrame = [
  line([1, 0], [99, 0]), line([100, 1], [100, 49]),
  line([99, 50], [1, 50]), line([0, 49], [0, 1]),
].join('');

describe('conservative recovery of unfinished Gerber geometry', () => {
  it.each([
    ['reconstructed', branchedRectangle(40, 20, 2, 2)],
    ['already closed', line([40, 20], [42, 20], [42, 22], [40, 22], [40, 20])],
  ])('does not report an %s 2 mm cutout as the board inside four detached outer edges', (_label, hole) => {
    const src = header + fragmentedFrame + hole;
    expect(extractOutline(src).points).toEqual([]);
    expect(extractOutline(src, { panel: true }).points).toEqual([]);
  });

  it('offers only the verified neighbor of an unfinished board and keeps its actual cutout', () => {
    const src = header + fragmentedFrame + branchedRectangle(40, 20, 2, 2) +
      branchedRectangle(110, 0, 20, 20) + branchedRectangle(116, 6, 2, 2);
    const result = extractOutline(src, { panel: false });
    expect(result.isPanel).toBe(true);
    expect(result.boards).toBeUndefined(); // No choice between multiple verified children.
    expect(result.bbox).toMatchObject({ minX: 110, maxX: 130, minY: 0, maxY: 20 });
    expect(result.holes).toHaveLength(1);
    expect(result.holes[0]).toContainEqual([116, 6]);
    const panel = extractOutline(src, { panel: true });
    expect(panel.bbox).toMatchObject({ minX: 0, maxX: 130, minY: 0 });
    expect(panel.bbox.maxY).toBeCloseTo(50, 6);
  });

  it('does not mistake four short, disconnected marks for an enclosing board', () => {
    const marks = [line([10, 0], [20, 0]), line([30, 10], [30, 20]),
      line([20, 30], [10, 30]), line([0, 20], [0, 10])].join('');
    const result = extractOutline(header + marks + branchedRectangle(12, 12, 4, 4));
    expect(result.bbox).toMatchObject({ minX: 12, maxX: 16, minY: 12, maxY: 16 });
  });

  it('extends free ends along their edges to a uniquely supported nearby T', () => {
    const o = extractOutline(header + line([-1, 0], [11, 0]) + line([10, 0.001], [10, 10]) +
      line([10, 10], [0, 10]) + line([0, 10], [0, 0.001]));
    expect(o.points).toContainEqual([0, 0]);
    expect(o.points).toContainEqual([10, 0]);
    expect(o.bbox).toMatchObject({ minX: 0, maxX: 10, minY: 0, maxY: 10 });
  });

  it('leaves the profile unfinished when two nearby edges could receive the same end', () => {
    const src = header + line([0, 0], [12, 0]) + line([10, 0.001], [10, 10]) +
      line([10, 10], [0, 10]) + line([0, 10], [0, 0]);
    expect(extractOutline(src).points).toContainEqual([10, 0]);
    expect(extractOutline(src + line([9.95, -0.002], [10.05, -0.002])).points).toEqual([]);
  });
});

it('validates a repair amongst 6,000 overlapping X ranges and still rejects a crossing', () => {
  const ring = (y: number): Point[] => [[0, y], [2, y], [2, y + 1], [0, y + 1], [0, y]];
  const known = Array.from({ length: 6_000 }, (_, i) => ring(2 * i));
  const safe = ring(12_001), crossing = ring(7_000.5);
  const repairs = new Map<Point[], OutlineSeams>([[safe, new Map()], [crossing, new Map()]]);
  expect(conflictingOutlineRepairs(known, repairs, [])).toEqual(new Set([crossing]));
});
