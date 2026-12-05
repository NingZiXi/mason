import { orientBoardPads, orientBoardRing, type JigPrintSide } from './component-relief';
import type { PadPolygon } from './gerber/pads';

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
  /** Display only: print this side with the photographed stencil face down. */
  stencilFlipped?: boolean;
}

/** The fields the CAD engine reads. */
export function enginePlacement(p: BoardPlacement | null): Pick<BoardPlacement, 'x' | 'y' | 'quarter'> | null {
  return p ? { x: p.x, y: p.y, quarter: p.quarter } : null;
}

/** One placement per printing side: a double-sided stencil holds both faces' copies. */
export type StencilPlacementPlans = Record<JigPrintSide, BoardPlacement | null>;

export const emptyPlacementPlans = (): StencilPlacementPlans => ({ top: null, bottom: null });

export const MAX_PLACEMENT_OFFSET = 300;
export const MIN_PLACEMENT_GRIP_MM = 1;
export const STENCIL_SIDES = ['top', 'bottom'] as const;
export const oppositePrintSide = (side: JigPrintSide): JigPrintSide => side === 'top' ? 'bottom' : 'top';

interface PlacementConfig {
  appMode?: 'jig' | 'stencil';
  stencilSharedSheet?: boolean;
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
  const sides = sharedStencilSheetActive(c) ? STENCIL_SIDES : [c.jigPrintSide];
  let hx = 0, hy = 0;
  let hasPlacement = false;
  for (const side of sides) {
    const bounds = placedBoardBounds(c, side);
    if (!bounds) continue;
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

export type StencilPlacementStatus = 'ready' | 'incomplete' | 'off-sheet' | 'not-enough-grip';
export function stencilPlacementStatus(c: ClampConfig): StencilPlacementStatus {
  if (c.appMode === 'stencil' || !c.stencilPlacementEnabled) return 'ready';
  const shared = sharedStencilSheetActive(c);
  if (shared && (!isValidPlacement(c.stencilPlacements.top) || !isValidPlacement(c.stencilPlacements.bottom))) return 'incomplete';
  const half = placedSlotHalfXY(c);
  if (!half) return 'ready';
  const hx = c.stencilSizeX / 2, hy = c.stencilSizeY / 2;
  const guard = GRIP_EPSILON;
  if (half.hx - c.pcbPocketClearance > hx + guard || half.hy - c.pcbPocketClearance > hy + guard) return 'off-sheet';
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
