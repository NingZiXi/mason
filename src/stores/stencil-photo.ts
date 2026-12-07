import { computed, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import type { JigPrintSide } from '../lib/component-relief';
import { boardPointInPhoto, photoCalibrationMap } from '../lib/stencil-align/calibration';
import type { Quad } from '../lib/stencil-align/quad';
import { emptyPlacementPlans, isValidPlacement, sameStencilPlacement, STENCIL_SIDES, type BoardPlacement, type QuarterTurn,
  type StencilPlacementPlans } from '../lib/stencil-placement';
import { useConfigStore } from './config';

export interface StencilPhotoReference {
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
  readonly quad: Quad;
  readonly quarter: QuarterTurn;
  readonly sides: readonly JigPrintSide[];
  readonly sheetX: number;
  readonly sheetY: number;
}

type ConfirmedStencilPhoto = StencilPhotoReference & { readonly placements: StencilPlacementPlans };

/** Project the actual PCB position into intrinsic photo pixels.
 * Apply photoView() to the image and to this path together for display rotation. */
export function photoOutlinePath(reference: Pick<StencilPhotoReference, 'quad' | 'sheetX' | 'sheetY'>,
  outline: ReadonlyArray<readonly [number, number]>, side: JigPrintSide, pose: BoardPlacement): string {
  if (outline.length < 3 || !isValidPlacement(pose)) return '';
  const map = photoCalibrationMap(reference.quad, reference.sheetX, reference.sheetY);
  if (!map) return '';
  const projected = outline.map(point => map.sheetToPhoto(boardPointInPhoto(pose, side, point)));
  if (projected.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) return '';
  return `M${projected.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')}Z`;
}

type PhotoScope = JigPrintSide | 'shared';

/** Keep accepted photos per sheet in this session. Keep image data separate from jig
 * parameters: no disk storage, undo snapshots, worker state or URL ownership. */
export const useStencilPhotoStore = defineStore('stencil-photo', () => {
  const config = useConfigStore();
  const references = shallowRef<Partial<Record<PhotoScope, ConfirmedStencilPhoto>>>({});
  const lastReference = shallowRef<ConfirmedStencilPhoto | null>(null);
  const scope = computed<PhotoScope>(() => config.config.stencilSharedSheet && config.config.stencilPlacementEnabled
    ? 'shared' : config.config.jigPrintSide);
  const reference = computed(() => {
    const current = references.value[scope.value];
    if (current) return current;
    // A photo that actually contains both faces can seed the separate layout;
    // a photo of the other sheet cannot. For shared setup the most recent
    // image is a starting point, never proof that two separate photos match.
    const candidate = lastReference.value;
    return candidate && (scope.value === 'shared' || candidate.sides.includes(scope.value)) ? candidate : null;
  });
  const matchesSheet = computed(() => !!reference.value
    && reference.value.sheetX === config.config.stencilSizeX
    && reference.value.sheetY === config.config.stencilSizeY);

  // A face counts only while its saved pose is still the one applied from
  // this photo. An earlier position from a different photo or a later edit
  // is not evidence that both stations belong to the same physical sheet.
  const confirmedPlacements = computed<StencilPlacementPlans>(() => {
    const saved = reference.value;
    const confirmed = emptyPlacementPlans();
    if (!saved?.placements || !matchesSheet.value) return confirmed;
    for (const side of STENCIL_SIDES) {
      const pose = config.config.stencilPlacements[side], registered = saved.placements[side];
      if (registered && !config.stencilPlacementDrafts[side] && sameStencilPlacement(pose, registered)) confirmed[side] = pose;
    }
    return confirmed;
  });
  function saveReference(input: StencilPhotoReference) {
    const placements = emptyPlacementPlans();
    for (const side of input.sides) {
      const pose = config.config.stencilPlacements[side];
      if (isValidPlacement(pose)) placements[side] = { ...pose };
    }
    const saved = { ...input, quad: input.quad.map(([x, y]) => [x, y]) as Quad, sides: [...input.sides], placements };
    lastReference.value = saved;
    references.value = { ...references.value, [scope.value]: saved };
  }
  function clearReference() { references.value = {}; lastReference.value = null; }
  watch(() => config.stencilPlacementSourceRevision, clearReference, { flush: 'sync' });

  return { reference, matchesSheet, confirmedPlacements, saveReference, clearReference };
});
