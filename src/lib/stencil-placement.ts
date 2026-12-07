import { orientBoardPads, orientBoardRing, type JigPrintSide } from './component-relief';
import type { PadPolygon } from './gerber/pads';
import { pointInPolygon } from './gerber/geometry';

export type QuarterTurn = 0 | 1 | 2 | 3;

/**
 * Where the board sits under the clamped stencil (jig mode). The printing-view
 * board (top view for the top side, flipped about X for the bottom side) is
 * turned quarter × 90° counter-clockwise, then moved (x, y) mm from the
 * stencil centre. Matches Python `_jig_placed_params`.
 */
export interface BoardPlacement {
  x: number;
  y: number;
  quarter: QuarterTurn;
  /** Print this side with the photographed stencil face down. */
  stencilFlipped?: boolean;
}

/** The fields the CAD engine reads. */
export interface EnginePlacement { x: number; y: number; quarter: QuarterTurn; stencil_flipped?: true }
export function enginePlacement(p: BoardPlacement | null, includeOrientation = false): EnginePlacement | null {
  return p ? { x: p.x, y: p.y, quarter: p.quarter, ...(includeOrientation && p.stencilFlipped ? { stencil_flipped: true } : {}) } : null;
}

/** One placement per printing side: a double-sided stencil holds both faces' copies. */
export type StencilPlacementPlans = Record<JigPrintSide, BoardPlacement | null>;

export const emptyPlacementPlans = (): StencilPlacementPlans => ({ top: null, bottom: null });

export const MAX_PLACEMENT_OFFSET = 300;
export const MIN_PLACEMENT_GRIP_MM = 1;
export const STENCIL_SIDES = ['top', 'bottom'] as const;
export const oppositePrintSide = (side: JigPrintSide): JigPrintSide => side === 'top' ? 'bottom' : 'top';

export function sameStencilPlacement(a: BoardPlacement | null, b: BoardPlacement | null): boolean {
  return a === b || a !== null && b !== null && a.x === b.x && a.y === b.y && a.quarter === b.quarter
    && !!a.stencilFlipped === !!b.stencilFlipped;
}

interface PlacementConfig {
  appMode?: 'jig' | 'stencil';
  stencilSharedSheet?: boolean;
  jigTrayMode?: 'single' | 'separate' | 'reversible';
  stencilPlacementEnabled: boolean;
  stencilPlacements: StencilPlacementPlans;
  jigPrintSide: JigPrintSide;
}

/** The placement used for the side being printed; null keeps the board centred. */
export function activeBoardPlacement(c: PlacementConfig): BoardPlacement | null {
  const placement = c.stencilPlacements[c.jigPrintSide];
  return c.stencilPlacementEnabled && isValidPlacement(placement) ? placement : null;
}

export function sharedStencilSheetActive(c: PlacementConfig): boolean {
  return c.appMode !== 'stencil' && c.stencilPlacementEnabled && c.stencilSharedSheet === true;
}

/** The other confirmed placement needed to size the shared platter and frames. */
export function peerBoardPlacement(c: PlacementConfig): BoardPlacement | null {
  if (!sharedStencilSheetActive(c)) return null;
  const peer = c.stencilPlacements[oppositePrintSide(c.jigPrintSide)];
  return isValidPlacement(peer) ? peer : null;
}

/** A single tray can keep the sheet clamped only if both positions use the same face. */
export function sharedStencilTrayPlacements(c: PlacementConfig) {
  const { top, bottom } = c.stencilPlacements;
  return sharedStencilSheetActive(c) && isValidPlacement(top) && isValidPlacement(bottom)
    && !!top.stencilFlipped === !!bottom.stencilFlipped ? { top, bottom } : null;
}

/** Geometry keys do not vary when switching the displayed station of one physical tray. */
export function placementGeometryKey(c: PlacementConfig): string | null {
  if (c.appMode === 'stencil' || !c.stencilPlacementEnabled) return null;
  const pair = sharedStencilTrayPlacements(c);
  return pair ? JSON.stringify(['shared-tray', enginePlacement(pair.top, true), enginePlacement(pair.bottom, true)])
    : JSON.stringify([c.jigPrintSide, enginePlacement(activeBoardPlacement(c)), enginePlacement(peerBoardPlacement(c))]);
}

/** The screen must refresh even when only the physical sheet orientation changes. */
export function placementPreviewKey(c: PlacementConfig): string | null {
  if (c.appMode === 'stencil' || !c.stencilPlacementEnabled) return null;
  function pose(p: BoardPlacement | null) {
    return p ? [p.x, p.y, p.quarter, p.stencilFlipped === true] : null;
  }
  return JSON.stringify([c.jigPrintSide, sharedStencilSheetActive(c), pose(activeBoardPlacement(c)), pose(peerBoardPlacement(c))]);
}

export function placeBoardPoint(p: BoardPlacement, [x, y]: readonly [number, number]): [number, number] {
  let u = x, v = y;
  for (let q = 0; q < p.quarter; q++) [u, v] = [-v, u];
  return [u + p.x, v + p.y];
}

/** Board ring in jig coordinates for the side being printed. */
export function placeBoardRing(ring: readonly (readonly [number, number])[], side: JigPrintSide, p: BoardPlacement): Array<[number, number]> {
  return orientBoardRing(ring, side).map(point => placeBoardPoint(p, point));
}

/** Paste openings of the printed side as they appear on the clamped stencil. */
export function placeBoardPads(pads: readonly PadPolygon[], side: JigPrintSide, p: BoardPlacement): PadPolygon[] {
  const ring = (points: ReadonlyArray<readonly [number, number]>) => points.map(point => placeBoardPoint(p, point));
  return orientBoardPads(pads, side).map(pad => {
    const [cx, cy] = placeBoardPoint(p, [pad.cx, pad.cy]);
    return { ...pad, cx, cy, parts: pad.parts.map(part => ({
      ...part, points: ring(part.points), ...(part.holes ? { holes: part.holes.map(ring) } : {}),
    })) };
  });
}

interface BoundsConfig extends PlacementConfig {
  pcbSizeX: number;
  pcbSizeY: number;
  pcbOutlinePoints: ReadonlyArray<readonly [number, number]>;
}

type BoardSize = Pick<BoundsConfig, 'pcbSizeX' | 'pcbSizeY' | 'pcbOutlinePoints'>;

export function boardOutlineForPlacement(c: BoardSize): ReadonlyArray<readonly [number, number]> {
  const w = c.pcbSizeX / 2, h = c.pcbSizeY / 2;
  return c.pcbOutlinePoints.length >= 3 ? c.pcbOutlinePoints : [[-w, -h], [w, -h], [w, h], [-w, h]];
}

/** The same ring in reference-photo coordinates, regardless of which way this side prints. */
export function sheetReferenceRing(ring: ReadonlyArray<readonly [number, number]>, side: JigPrintSide, p: BoardPlacement) {
  return orientBoardRing(placeBoardRing(ring, side, p), p.stencilFlipped ? 'bottom' : 'top');
}

/** Axis-aligned bounds of the placed board in jig coordinates, or null when centred. */
export function placedBoardBounds(c: BoundsConfig, side = c.jigPrintSide) {
  const placement = c.stencilPlacements[side];
  if (!c.stencilPlacementEnabled || !isValidPlacement(placement)) return null;
  const ring = boardOutlineForPlacement(c);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of placeBoardRing(ring, side, placement)) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

interface ClampConfig extends BoundsConfig {
  pcbPocketClearance: number;
  stencilSizeX: number;
  stencilSizeY: number;
  stencilLip: number;
  windowGap: number;
  topCoverHeight: number;
  baseHeight: number;
  platterCornerRadius: number;
}

/** Both trays must enter the same centred window. Missing poses do not enlarge it. */
export function placedSlotHalfXY(c: BoundsConfig & { pcbPocketClearance: number }) {
  const reversible = c.appMode !== 'stencil' && !sharedStencilSheetActive(c) && c.jigTrayMode === 'reversible';
  const sides = sharedStencilSheetActive(c) || reversible ? STENCIL_SIDES : [c.jigPrintSide];
  let hx = 0, hy = 0;
  let hasPlacement = false;
  for (const side of sides) {
    const bounds = placedBoardBounds(c, side);
    if (!bounds) {
      if (reversible) { hx = Math.max(hx, c.pcbSizeX / 2); hy = Math.max(hy, c.pcbSizeY / 2); }
      continue;
    }
    hasPlacement = true;
    hx = Math.max(hx, -bounds.minX, bounds.maxX);
    hy = Math.max(hy, -bounds.minY, bounds.maxY);
  }
  return hasPlacement ? { hx: hx + c.pcbPocketClearance, hy: hy + c.pcbPocketClearance } : null;
}

const SHARED_SLOT_WALL = 0.4;
const GRIP_EPSILON = 1e-6;

/** Keep the common frame and its contact faces in sync with Python's _shared_slot_profile. */
export function sharedSlotProfile(c: ClampConfig, half = placedSlotHalfXY(c)) {
  if (!half || !activeBoardPlacement(c) || !peerBoardPlacement(c)) return { rim: 0, compact: false };
  const bevel = c.baseHeight > 0.75 ? 0.75 : 0;
  const corner = Math.max(0, c.platterCornerRadius - bevel) * (1 - 1 / Math.SQRT2);
  const rim = SHARED_SLOT_WALL + bevel + corner;
  const space = Math.min(c.stencilSizeX / 2 - half.hx, c.stencilSizeY / 2 - half.hy);
  const compact = space - rim - c.windowGap - frameContactAllowance(c) < MIN_PLACEMENT_GRIP_MM - GRIP_EPSILON
    && space - SHARED_SLOT_WALL - c.windowGap >= MIN_PLACEMENT_GRIP_MM - GRIP_EPSILON;
  return { rim: compact ? SHARED_SLOT_WALL : rim, compact };
}

/** Suggest a window clearance only when it preserves the selected lip and
 * gives the frame room to grip. Never change the selected clearance silently. */
export function suggestedSharedWindowGap(c: ClampConfig): number | null {
  if (!sharedStencilSheetActive(c) || stencilPlacementStatus(c) !== 'not-enough-grip') return null;
  const half = placedSlotHalfXY(c)!;
  const available = Math.min(c.stencilSizeX / 2 - half.hx, c.stencilSizeY / 2 - half.hy);
  const maxGap = Math.min(available - SHARED_SLOT_WALL, c.stencilLip) - MIN_PLACEMENT_GRIP_MM;
  // Round down to a useful print setting and retain at least .05 mm on paper.
  const suggestion = Math.round(Math.floor((maxGap - .05 + GRIP_EPSILON) * 20) * 5) / 100;
  return suggestion >= .25 && suggestion < c.windowGap - GRIP_EPSILON
    && stencilPlacementStatus({ ...c, windowGap: suggestion }) === 'ready' ? suggestion : null;
}

/** The lower end of the A cover's loft overshoots the B window at the sheet plane. */
function coverContactAllowance(topCoverHeight: number): number {
  const pad = 0.2;
  return pad + pad * (topCoverHeight - 0.4) / (topCoverHeight + 2 * pad);
}

/** Either mating face can be the narrower contact surface. */
export function frameContactAllowance(c: Pick<ClampConfig, 'baseHeight' | 'topCoverHeight'>): number {
  return Math.max(c.baseHeight > 1 ? 1 : 0, coverContactAllowance(c.topCoverHeight));
}

// Minimum continuous material between the clearance-expanded PCB slots.
const SHARED_SLOT_WEB = 0.4;
type SlotRing = ReadonlyArray<readonly [number, number]>;
type SlotPoint = SlotRing[number];
const crossSlotEdge = (a: SlotPoint, b: SlotPoint, p: SlotPoint) =>
  (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);

function slotPointDistanceSquared(p: SlotPoint, a: SlotPoint, b: SlotPoint) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const lengthSquared = dx * dx + dy * dy;
  const ux = p[0] - a[0], uy = p[1] - a[1];
  const t = lengthSquared ? Math.max(0, Math.min(1, (ux * dx + uy * dy) / lengthSquared)) : 0;
  return (ux - t * dx) ** 2 + (uy - t * dy) ** 2;
}

function slotEdgesTooClose(a: SlotPoint, b: SlotPoint, c: SlotPoint, d: SlotPoint, separation: number) {
  if (Math.min(a[0], b[0]) - Math.max(c[0], d[0]) > separation
    || Math.min(c[0], d[0]) - Math.max(a[0], b[0]) > separation
    || Math.min(a[1], b[1]) - Math.max(c[1], d[1]) > separation
    || Math.min(c[1], d[1]) - Math.max(a[1], b[1]) > separation) return false;
  const abC = crossSlotEdge(a, b, c), abD = crossSlotEdge(a, b, d);
  const cdA = crossSlotEdge(c, d, a), cdB = crossSlotEdge(c, d, b);
  if (abC * abD < 0 && cdA * cdB < 0) return true;
  const limit = separation * separation;
  return slotPointDistanceSquared(a, c, d) <= limit || slotPointDistanceSquared(b, c, d) <= limit
    || slotPointDistanceSquared(c, a, b) <= limit || slotPointDistanceSquared(d, a, b) <= limit;
}

/** Test the placed outlines, not their axis-aligned boxes. Two round buffered
 * slots can only leave a continuous wall when the original borders are separated
 * by both clearances plus the wall width. CAD checks the manufactured polygons. */
function sharedStencilSlotsOverlap(c: ClampConfig, pair: NonNullable<ReturnType<typeof sharedStencilTrayPlacements>>) {
  const topBounds = placedBoardBounds(c, 'top')!, bottomBounds = placedBoardBounds(c, 'bottom')!;
  const separation = Math.max(0, c.pcbPocketClearance) * 2 + SHARED_SLOT_WEB - GRIP_EPSILON;
  if (Math.max(topBounds.minX - bottomBounds.maxX, bottomBounds.minX - topBounds.maxX,
    topBounds.minY - bottomBounds.maxY, bottomBounds.minY - topBounds.maxY) > separation) return false;
  const board = boardOutlineForPlacement(c);
  const top = placeBoardRing(board, 'top', pair.top), bottom = placeBoardRing(board, 'bottom', pair.bottom);
  if (pointInPolygon(top[0][0], top[0][1], bottom) || pointInPolygon(bottom[0][0], bottom[0][1], top)) return true;
  for (let i = 0; i < top.length; i++) {
    const a = top[i], b = top[(i + 1) % top.length];
    for (let j = 0; j < bottom.length; j++) {
      if (slotEdgesTooClose(a, b, bottom[j], bottom[(j + 1) % bottom.length], separation)) return true;
    }
  }
  return false;
}
export type StencilPlacementStatus = 'ready' | 'incomplete' | 'off-sheet' | 'not-enough-grip' | 'orientation-mismatch' | 'pockets-overlap';
export function stencilPlacementStatus(c: ClampConfig): StencilPlacementStatus {
  if (c.appMode === 'stencil' || !c.stencilPlacementEnabled) return 'ready';
  const shared = sharedStencilSheetActive(c);
  if (shared && (!isValidPlacement(c.stencilPlacements.top) || !isValidPlacement(c.stencilPlacements.bottom))) return 'incomplete';
  const pair = sharedStencilTrayPlacements(c);
  if (shared && !pair) return 'orientation-mismatch';
  const half = placedSlotHalfXY(c);
  if (!half) return 'ready';
  const hx = c.stencilSizeX / 2, hy = c.stencilSizeY / 2;
  const guard = GRIP_EPSILON;
  if (half.hx - c.pcbPocketClearance > hx + guard || half.hy - c.pcbPocketClearance > hy + guard) return 'off-sheet';
  if (pair && sharedStencilSlotsOverlap(c, pair)) return 'pockets-overlap';
  const { rim, compact } = sharedSlotProfile(c, half);
  const loss = c.windowGap + (compact ? 0 : frameContactAllowance(c));
  const grip = Math.min(hx - Math.max(hx - c.stencilLip, half.hx + rim), hy - Math.max(hy - c.stencilLip, half.hy + rim)) - loss;
  return grip + guard >= MIN_PLACEMENT_GRIP_MM ? 'ready' : 'not-enough-grip';
}

export function isValidPlacement(p: unknown): p is BoardPlacement {
  if (!p || typeof p !== 'object') return false;
  const { x, y, quarter, stencilFlipped } = p as Record<string, unknown>;
  return typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= MAX_PLACEMENT_OFFSET
    && typeof y === 'number' && Number.isFinite(y) && Math.abs(y) <= MAX_PLACEMENT_OFFSET
    && (stencilFlipped === undefined || typeof stencilFlipped === 'boolean')
    && (quarter === 0 || quarter === 1 || quarter === 2 || quarter === 3);
}
