import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useConfigStore } from '../../stores/config';
import { photoOutlinePath, useStencilPhotoStore } from '../../stores/stencil-photo';
import type { JigPrintSide } from '../component-relief';
import type { PanelVariant } from '../gerber/panel';
import { placementExportStatus } from '../export-readiness';
import { buildScadParams } from '../model-params';
import type { BoardPlacement } from '../stencil-placement';
import type { Quad } from '../stencil-align/quad';

function sample() {
  const quad: Quad = [[20, 30], [220, 30], [220, 130], [20, 130]];
  const sides: JigPrintSide[] = ['top'];
  return { blob: new Blob(['photo'], { type: 'image/jpeg' }), width: 240, height: 160,
    quad, quarter: 1 as const, sides, sheetX: 100, sheetY: 50 };
}

function importBoard(store: ReturnType<typeof useConfigStore>, board: PanelVariant) {
  store.applyGerberImport({ filename: 'same.zip', isPanel: false, hasPads: false,
    variants: { panel: board, single: board }, mode: 'panel' });
}

describe('confirmed stencil photo', () => {
  let pinia: ReturnType<typeof createPinia>;
  beforeEach(() => { pinia = createPinia(); setActivePinia(pinia); });
  afterEach(() => { disposePinia(pinia); });

  it('retains the blob and owns a copy of the accepted corners and faces as the form changes', () => {
    const config = useConfigStore(), photo = useStencilPhotoStore();
    const input = sample();
    config.config.stencilSizeX = input.sheetX;
    config.config.stencilSizeY = input.sheetY;
    photo.saveReference(input);
    expect(photo.matchesSheet).toBe(true);
    input.quad[0][0] = 0;
    input.sides.push('bottom');
    expect(photo.reference?.blob).toBe(input.blob);
    expect(photo.reference?.quad[0]).toEqual([20, 30]);
    expect(photo.reference?.sides).toEqual(['top']);

    config.config.stencilSizeX = 120;
    expect(photo.matchesSheet).toBe(false);
    expect(photo.reference?.blob).toBe(input.blob);
    config.config.stencilSizeX = input.sheetX;
    config.config.appMode = 'stencil';
    config.config.stencilSharedSheet = true;
    config.config.appMode = 'jig';
    expect(photo.matchesSheet).toBe(true);
    expect(photo.reference?.blob).toBe(input.blob);
  });

  it('drops a reference when another board is deliberately imported under the same filename', () => {
    const config = useConfigStore(), photo = useStencilPhotoStore();
    const board: PanelVariant = { width: 2, height: 1, center: { x: 0, y: 0 },
      outlinePoints: [[-1, -.5], [1, -.5], [1, .5], [-1, .5]], outlineHoles: [] };
    importBoard(config, board);
    photo.saveReference(sample());
    expect(photo.reference).toBeTruthy();
    importBoard(config, board);
    expect(photo.reference).toBeNull();
    expect(photo.matchesSheet).toBe(false);
  });

  it('keeps the accepted photo for the current panel scope and discards it when selecting a child', () => {
    const config = useConfigStore(), photo = useStencilPhotoStore();
    const panel: PanelVariant = { width: 40, height: 20, center: { x: 0, y: 0 },
      outlinePoints: [[-20, -10], [20, -10], [20, 10], [-20, 10]], outlineHoles: [] };
    const board: PanelVariant = { width: 10, height: 8, center: { x: 5, y: 4 },
      outlinePoints: [[-5, -4], [5, -4], [5, 4], [-5, 4]], outlineHoles: [] };
    config.applyGerberImport({ filename: 'panel.zip', isPanel: true, hasPads: false,
      variants: { panel, single: board, boards: [board] }, mode: 'panel' });
    const applied = sample();
    photo.saveReference(applied);
    config.setPanelMode('panel');
    expect(photo.reference?.blob).toBe(applied.blob);
    config.setPanelBoard(0);
    expect(photo.reference).toBeNull();
  });

  it('retains a separate photo for each physical sheet', () => {
    const config = useConfigStore(), photo = useStencilPhotoStore();
    const top = sample();
    photo.saveReference(top);
    config.setJigPrinting('bottom', 'separate');
    expect(photo.reference).toBeNull();
    const bottom = { ...sample(), blob: new Blob(['bottom']), sides: ['bottom'] as JigPrintSide[] };
    photo.saveReference(bottom);
    expect(photo.reference?.blob).toBe(bottom.blob);
    config.setJigPrinting('top');
    expect(photo.reference?.blob).toBe(top.blob);
  });

  it('can explicitly discard the saved reference', () => {
    const photo = useStencilPhotoStore(), input = sample();
    photo.saveReference(input);
    photo.clearReference();
    expect(photo.reference).toBeNull();
    expect(photo.matchesSheet).toBe(false);
  });

  describe('turning photo placement into a shared tray', () => {
    it('opens a fresh shared tray before any photo, then accepts two manually confirmed slots', () => {
      const config = useConfigStore(), photo = useStencilPhotoStore();
      importBoard(config, { width: 40, height: 24, center: { x: 0, y: 0 },
        outlinePoints: [[-20, -12], [20, -12], [20, 12], [-20, 12]], outlineHoles: [] });
      expect(config.config.stencilPlacementEnabled).toBe(false);
      expect(photo.reference).toBeNull();
      config.setSharedStencilSheet(true, photo.confirmedPlacements);
      expect(config.config.stencilPlacementEnabled).toBe(true);
      expect(placementExportStatus(config)).toBe('incomplete');
      config.setStencilPlacement('top', { x: 0, y: 22, quarter: 0 });
      expect(placementExportStatus(config)).toBe('incomplete');
      config.setStencilPlacement('bottom', { x: 0, y: -22, quarter: 0 });
      expect(placementExportStatus(config)).toBe('ready');
      expect(buildScadParams(config.config)).toMatchObject({ shared_stencil_tray: true,
        pcb_placement: { y: 22 }, pcb_placement_peer: { y: -22 } });
      expect(photo.reference).toBeNull();
    });

    const top: BoardPlacement = { x: 1.25, y: 22, quarter: 2, stencilFlipped: true };
    const bottom: BoardPlacement = { x: -.75, y: -22, quarter: 2, stencilFlipped: true };
    const poses = { top, bottom };

    function preparedPhoto(sides: JigPrintSide[], placements = poses) {
      const config = useConfigStore(), photo = useStencilPhotoStore();
      importBoard(config, { width: 50, height: 24, center: { x: 0, y: 0 },
        outlinePoints: [[-25, -12], [25, -12], [25, 12], [-25, 12]], outlineHoles: [] });
      Object.assign(config.config, { stencilSizeX: 120, stencilSizeY: 100, stencilLip: 12 });
      config.setStencilPlacements(placements);
      const quad: Quad = [[20, 20], [260, 20], [260, 220], [20, 220]];
      photo.saveReference({ ...sample(), width: 280, height: 240, quad, sides, sheetX: 120, sheetY: 100 });
      return { config, photo };
    }

    it('uses both positions from the same photo without asking the user to confirm them again', () => {
      const { config, photo } = preparedPhoto(['top', 'bottom']);
      config.setSharedStencilSheet(true, photo.confirmedPlacements);
      expect(config.config.stencilPlacements).toEqual(poses);
      expect(config.stencilPlacementHasDrafts).toBe(false);
      expect(placementExportStatus(config)).toBe('ready');
      expect(buildScadParams(config.config)).toMatchObject({
        shared_stencil_tray: true,
        pcb_placement: { x: 1.25, y: 22, quarter: 2, stencil_flipped: true },
        pcb_placement_peer: { x: -.75, y: -22, quarter: 2, stencil_flipped: true },
      });
    });

    it('keeps the photo-confirmed side and only asks to review the peer from a different setup', () => {
      const { config, photo } = preparedPhoto(['top']);
      config.setSharedStencilSheet(true, photo.confirmedPlacements);
      expect(config.config.stencilPlacements).toEqual({ top, bottom: null });
      expect(config.stencilPlacementDrafts).toEqual({ top: null, bottom });
      expect(placementExportStatus(config)).toBe('incomplete');
    });

    it('does not promote a position that was manually edited after it was applied from the photo', () => {
      const { config, photo } = preparedPhoto(['top', 'bottom']);
      const moved = { ...bottom, x: 4 };
      config.setStencilPlacement('bottom', moved);
      config.setSharedStencilSheet(true, photo.confirmedPlacements);
      expect(config.config.stencilPlacements).toEqual({ top, bottom: null });
      expect(config.stencilPlacementDrafts).toEqual({ top: null, bottom: moved });
      expect(placementExportStatus(config)).toBe('incomplete');
    });

    it('does not apply old photo confirmation to the same offsets on a different sheet size', () => {
      const { config, photo } = preparedPhoto(['top', 'bottom']);
      config.config.stencilSizeX += 10;
      config.setStencilPlacements(poses);
      expect(photo.matchesSheet).toBe(false);
      config.setSharedStencilSheet(true, photo.confirmedPlacements);
      expect(config.config.stencilPlacements).toEqual({ top: null, bottom: null });
      expect(config.stencilPlacementDrafts).toEqual(poses);
      expect(placementExportStatus(config, !photo.matchesSheet)).toBe('photo-size-changed');
    });

    it('still flags overlapping pockets even if both positions came from that photograph', () => {
      const { config, photo } = preparedPhoto(['top', 'bottom'], { top, bottom: { ...bottom, y: 18 } });
      config.setSharedStencilSheet(true, photo.confirmedPlacements);
      expect(placementExportStatus(config)).toBe('pockets-overlap');
    });
  });

  it('projects the actual flipped pose into unrotated image pixels', () => {
    const input = sample();
    expect(photoOutlinePath(input, [[0, 0], [2, 0], [2, 1]], 'bottom',
      { x: 5, y: -10, quarter: 1, stencilFlipped: true })).toBe('M130.0,60.0L130.0,64.0L132.0,64.0Z');
    expect(photoOutlinePath(input, [[0, 0], [2, 0]], 'top', { x: 0, y: 0, quarter: 0 })).toBe('');
  });
});
