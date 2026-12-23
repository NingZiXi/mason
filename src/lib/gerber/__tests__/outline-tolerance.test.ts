import { describe, expect, it } from 'vitest';
import { readGerberCommands } from '../commands';
import { extractPads } from '../pads';
import { extractOutline, type GerberOutline } from '../parser';

type P = [number, number];
interface Edge { a: P; b: P; c?: P; ccw?: boolean }
/** Modelled on the board in issue #13: 71.20 × 48.72 mm, rounded, with a top notch. */
const W = 71.2, H = 48.72, R = 2, L = 38.6, N = 61.4, D = 6.8;
const board: Edge[] = [
  { a: [0, R], b: [0, H - R] }, { a: [0, H - R], b: [R, H], c: [R, H - R] },
  { a: [R, H], b: [L - R, H] }, { a: [L - R, H], b: [L, H - R], c: [L - R, H - R] },
  { a: [L, H - R], b: [L, H - D + R] }, { a: [L, H - D + R], b: [L + R, H - D], c: [L + R, H - D + R], ccw: true },
  { a: [L + R, H - D], b: [N - R, H - D] }, { a: [N - R, H - D], b: [N, H - D + R], c: [N - R, H - D + R], ccw: true },
  { a: [N, H - D + R], b: [N, H - R] }, { a: [N, H - R], b: [N + R, H], c: [N + R, H - R] },
  { a: [N + R, H], b: [W - R, H] }, { a: [W - R, H], b: [W, H - R], c: [W - R, H - R] },
  { a: [W, H - R], b: [W, R] }, { a: [W, R], b: [W - R, 0], c: [W - R, R] },
  { a: [W - R, 0], b: [R, 0] }, { a: [R, 0], b: [0, R], c: [R, R] },
];
const q = (v: number) => Math.round(v * 1e5);
const at = (p: P) => `X${q(p[0])}Y${q(p[1])}`;
const draw = ({ a, b, c, ccw }: Edge) => c
  ? `${ccw ? 'G03' : 'G02'}${at(b)}I${q(c[0] - a[0])}J${q(c[1] - a[1])}D01*` : `G01${at(b)}D01*`;
const HEADER = '%FSLAX45Y45*%\n%MOMM*%\n%ADD10C,0.254*%\nG75*\nG54D10*\n';
const file = (body: string, header = HEADER) => `${header}${body}\nM02*\n`;
const loose = (edges: Edge[]) => file(edges.map(edge => `G01${at(edge.a)}D02*\n${draw(edge)}`).join('\n'));
const joined = (edges: Edge[]) => [`G01${at(edges[0].a)}D02*`, ...edges.map(draw)].join('\n');
const moved = ({ a, b, c, ccw }: Edge, dx: number, dy: number): Edge => ({ ccw, a: [a[0] + dx, a[1] + dy],
  b: [b[0] + dx, b[1] + dy], c: c && [c[0] + dx, c[1] + dy] });
const reversed = ({ a, b, c, ccw }: Edge): Edge => ({ a: b, b: a, c, ccw: !ccw });
const edit = (index: number, change: (edge: Edge) => Edge) => board.map((edge, i) => i === index ? change(edge) : edge);
const area = (points: P[]) => Math.abs(points.reduce((sum, [x, y], i) => {
  const [nx, ny] = points[(i + 1) % points.length];
  return sum + x * ny - nx * y;
}, 0) / 2);
const clean = extractOutline(file(joined(board)));

/** The notch and fillets must survive, not just the overall size. */
function expectBoard(outline: GerberOutline, slack = 0.01) {
  expect(outline.diagnosis).toBeUndefined();
  expect(outline.isPanel).toBe(false);
  expect(outline.holes).toHaveLength(0);
  expect(Math.abs(outline.bbox.maxX - outline.bbox.minX - W)).toBeLessThanOrEqual(slack);
  expect(Math.abs(outline.bbox.maxY - outline.bbox.minY - H)).toBeLessThanOrEqual(slack);
  expect(Math.abs(area(outline.points) - area(clean.points))).toBeLessThanOrEqual(slack * 250);
}

describe('edges drawn more than once', () => {
  it.each<[string, Edge[]]>([
    ['one line', [...board, board[2]]],
    ['one line, reversed', [...board, reversed(board[2])]],
    ['one arc', [...board, board[3]]],
    ['one arc, reversed', [...board, reversed(board[3])]],
    ['one arc with a rounded centre', [...board, { ...board[3], c: [L - R + 2e-5, H - R] }]],
    ['one line again as two halves', [...board, { a: [R, H], b: [20, H] }, { a: [20, H], b: [L - R, H] }]],
    ['every edge', [...board, ...board]],
    ['every edge, reversed', [...board, ...board.map(reversed)]],
  ])('still finds the board: %s', (_, edges) => expectBoard(extractOutline(loose(edges))));

  it('does not call two copies of a contour a panel', () => {
    expectBoard(extractOutline(file(`${joined(board)}\n${joined(board)}`)));
    expectBoard(extractOutline(file(`${joined(board)}\n${joined(board.map(edge => moved(edge, 0.01, 0.01)))}`)), 0.02);
  });

  it('does not turn the inner edge of a thin band into a board-sized hole', () => {
    const rect = (inset: number): string => {
      const p: P[] = [[inset, inset], [50 - inset, inset], [50 - inset, 40 - inset], [inset, 40 - inset]];
      return joined(p.map((a, i) => ({ a, b: p[(i + 1) % 4] })));
    };
    const outline = extractOutline(file(`G36*\n${rect(0)}\nG37*\n%LPC*%\nG36*\n${rect(0.25)}\nG37*`));
    expect(outline.holes).toHaveLength(0);
    expect(outline.bbox).toMatchObject({ minX: 0, maxX: 50, minY: 0, maxY: 40 });
    expect(extractOutline(file(`${rect(0)}\n${rect(3)}`)).holes).toHaveLength(1);
  });

  it('keeps small holes that sit close together', () => {
    const hole = (x: number) => joined([{ a: [x, 20], b: [x, 20], c: [x + 0.25, 20] }]);
    const rect = joined([{ a: [0, 0], b: [50, 0] }, { a: [50, 0], b: [50, 40] }, { a: [50, 40], b: [0, 40] }, { a: [0, 40], b: [0, 0] }]);
    expect(extractOutline(file([rect, hole(10), hole(10.6), hole(11.2)].join('\n'))).holes).toHaveLength(3);
  });
});

describe('small gaps', () => {
  it.each([0.03, 0.05, 0.1, 0.2, 0.3, 0.5])('joins a line that sits %s mm to the side and reports it', gap => {
    const outline = extractOutline(loose(edit(2, edge => moved(edge, 0, gap))));
    expectBoard(outline, gap + 0.01);
    if (gap < 0.1) expect(outline.repairs).toBeUndefined();
    else {
      expect(outline.repairs).toHaveLength(2);
      for (const repair of outline.repairs!) expect(repair.gap).toBeCloseTo(gap, 4);
      expect(outline.repairs!.some(({ at: [x, y] }) => Math.hypot(x - R, y - H) <= gap + 1e-6)).toBe(true);
    }
  });

  it('says nothing about repairs on a clean outline', () => expect(clean.repairs).toBeUndefined());

  it('does not guess once a gap could hide a real feature', () => {
    const outline = extractOutline(loose(edit(2, ({ a, b }) => ({ a: [a[0] + 0.8, a[1]], b }))));
    expect(outline.points).toHaveLength(0);
    expect(outline.diagnosis!.branches).toHaveLength(0);
    expect(outline.diagnosis!.breaks).toHaveLength(2);
    for (const end of outline.diagnosis!.breaks) expect(end.gap).toBeCloseTo(0.8, 4);
  });

  it('does not choose between two equally plausible ends', () => {
    const outline = extractOutline(loose([...edit(2, ({ a, b }) => ({ a: [a[0] + 0.3, a[1]], b })), { a: [R - 0.05, H + 0.3], b: [R - 3, H + 6] }]));
    expect(outline.points).toHaveLength(0);
    expect(outline.diagnosis!.breaks.length).toBeGreaterThanOrEqual(3);
  });
});

it('points at the junctions when the boundary is ambiguous', () => {
  const outline = extractOutline(loose([...board, { a: [L - R, H], b: [N + R, H] }]));
  expect(outline.points).toHaveLength(0);
  expect(outline.diagnosis!.branches).toHaveLength(2);
  expect(outline.diagnosis!.breaks).toHaveLength(0);
});

it('reports an empty file without inventing breaks', () => {
  expect(extractOutline(file('')).diagnosis).toEqual({ strokes: [], breaks: [], branches: [] });
});

describe('command spellings', () => {
  const body = joined(board);
  it.each([
    ['short codes', file(body.replace(/([GD])0/g, '$1'))],
    ['everything on one line', file(body).replace(/\n/g, '')],
    ['carriage returns only', file(body).replace(/\n/g, '\r')],
    ['omitted repeated D01', file(body.split('\n').map((line, i) => i > 1 ? line.replace('D01', '') : line).join('\n'))],
    ['line numbers', file(body.split('\n').map((line, i) => `N${i}${line}`).join('\n'))],
    ['one parameter block', file(body, '%FSLAX45Y45*MOMM*%\nG75*\n')],
    ['a parameter block over two lines', file(body, '%FSLAX45Y45*\nMOMM*%\nG75*\n')],
    ['G71 instead of MO', file(body, '%FSLAX45Y45*%\nG71*\nG75*\n')],
    ['single quadrant arcs', file(body.replace(/I-?(\d+)J-?(\d+)/g, 'I$1J$2'), '%FSLAX45Y45*%\n%MOMM*%\nG74*\n')],
  ])('reads %s', (_, text) => {
    const outline = extractOutline(text);
    expectBoard(outline);
    expect(outline.units).toBe('mm');
  });

  it('reads G70 as inches', () => expect(extractOutline(file(body, '%FSLAX45Y45*%\nG70*\nG75*\n')).bbox.maxX).toBeCloseTo(W * 25.4, 3));

  it('skips comments that contain stars or look like commands', () => {
    expect(readGerberCommands('G04 *** X1Y1D01 ***\nG4 G74*\nX1Y1D02*')).toEqual(['X1Y1D02*']);
  });

  it('does not lose the drawing after an unterminated parameter block', () => {
    expect(readGerberCommands('%LPD*\nX1Y1D02*')).toEqual(['%LPD*%', 'X1Y1D02*']);
  });

  it('gives paste pads the same reading', () => {
    const normal = '%FSLAX24Y24*%\n%MOMM*%\n%AMBOX*21,1,1,0.5,0,0,0*%\n%ADD10BOX*%\n%ADD11C,1*%\nG54D10*\nX10000Y10000D03*\nX20000Y10000D03*\nG54D11*\nX50000Y50000D02*\nG01X60000Y50000D01*\nM02*';
    const compact = '%FSLAX24Y24*MOMM*%%AMBOX*21,1,1,0.5,0,0,0*%\n%ADD10BOX*ADD11C,1*%\nD10*X10000Y10000D3*X20000Y10000*D11*X50000Y50000D2*G1X60000Y50000D1*M02*';
    expect(extractPads(normal).pads).toHaveLength(3);
    expect(extractPads(compact).pads).toEqual(extractPads(normal).pads);
  });
});
