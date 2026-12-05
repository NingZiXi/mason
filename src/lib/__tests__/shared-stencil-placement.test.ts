import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { buildScadParams, modelParamsHash, scadPartHash } from '../model-params';
import { effectiveInsertHeight } from '../component-relief';
import { placementExportStatus } from '../export-readiness';
import { watchPreviewGeometryChanges } from '../preview-params';
import { DEFAULT, platterHalfXY, useConfigStore } from '../../stores/config';
import { sharedSlotProfile, stencilPlacementStatus, suggestedSharedWindowGap, type BoardPlacement } from '../stencil-placement';

const top: BoardPlacement = { x: 2, y: 18, quarter: 0, stencilFlipped: true };
const bottom: BoardPlacement = { x: 25, y: -20, quarter: 1, stencilFlipped: true };
const sharedConfig = () => ({ ...DEFAULT, pcbSizeX: 50, pcbSizeY: 24,
  stencilSizeX: 100, stencilSizeY: 120, stencilLip: 20, pcbOutlinePoints: [],
  stencilPlacementEnabled: true, stencilSharedSheet: true,
  stencilPlacements: { top, bottom } });

describe('two printing faces on one metal stencil', () => {
  it('uses the greatest reach of either tray for both frame windows', () => {
    const c = sharedConfig();
    const front = platterHalfXY({ ...c, jigPrintSide: 'top' });
    const rear = platterHalfXY({ ...c, jigPrintSide: 'bottom' });
    // Mirrors the Python geometry test: allowance for the bevel plus a continuous slot wall.
    expect(front.hx).toBeCloseTo(39.44835, 5);
    expect(front.hy).toBeCloseTo(47.44835, 5);
    expect(rear).toEqual(front);
  });

  it('requires the true bevel contact area as well as an intact wall around the slot', () => {
    const c = { ...sharedConfig(), stencilSizeX: 100, stencilSizeY: 120, stencilLip: 2.3 };
    expect(stencilPlacementStatus(c)).toBe('not-enough-grip');
    expect(stencilPlacementStatus({ ...c, stencilLip: 2.6 })).toBe('ready');
    expect(stencilPlacementStatus({ ...c, stencilLip: 20,
      stencilPlacements: { top, bottom: { ...bottom, y: -34.9 } } })).toBe('not-enough-grip');
  });

  it('requires the user to accept a smaller window gap for a near-edge shared sheet', () => {
    const config = { ...sharedConfig(), stencilSizeY: 100, stencilLip: 8, windowGap: .5,
      stencilPlacements: { top: { x: -.06, y: 35.95, quarter: 2 as const, stencilFlipped: true }, bottom } };
    expect(stencilPlacementStatus(config)).toBe('not-enough-grip');
    expect(suggestedSharedWindowGap(config)).toBe(.4);
    expect(config.windowGap).toBe(.5);
    const accepted = { ...config, windowGap: .4 };
    expect(sharedSlotProfile(accepted)).toEqual({ compact: true, rim: .4 });
    expect(stencilPlacementStatus(accepted)).toBe('ready');
    expect(platterHalfXY(accepted).hy).toBeCloseTo(48.55);
  });

  it('passes a single canonical tray with both poses for either displayed face', () => {
    const c = sharedConfig();
    const frontConfig = { ...c, jigPrintSide: 'top' as const };
    const rearConfig = { ...c, jigPrintSide: 'bottom' as const };
    const front = buildScadParams(frontConfig);
    const rear = buildScadParams(rearConfig);
    expect(front).toMatchObject({ jig_print_side: 'top', shared_stencil_tray: true,
      pcb_placement: { x: 2, y: 18, quarter: 0, stencil_flipped: true },
      pcb_placement_peer: { x: 25, y: -20, quarter: 1, stencil_flipped: true } });
    expect(rear).toEqual(front);
    expect(modelParamsHash(frontConfig)).toBe(modelParamsHash(rearConfig));
    expect(scadPartHash(front, 'insert')).toBe(scadPartHash(rear, 'insert'));
    expect(scadPartHash(front, 'base')).toBe(scadPartHash(rear, 'base'));
    expect(scadPartHash(front, 'cover')).toBe(scadPartHash(rear, 'cover'));
  });

  it('keeps Soundjoy front and back together without reducing the normal frame gap', () => {
    const c = { ...sharedConfig(), stencilSizeY: 100, stencilLip: 8,
      stencilPlacements: {
        top: { x: .02, y: 22.05, quarter: 2 as const, stencilFlipped: true },
        bottom: { x: 0, y: -22.13, quarter: 2 as const, stencilFlipped: true },
      } };
    expect(c.windowGap).toBe(.5);
    expect(stencilPlacementStatus(c)).toBe('ready');
    expect(buildScadParams(c)).toMatchObject({ shared_stencil_tray: true, pcb_placement: { y: 22.05 }, pcb_placement_peer: { y: -22.13 } });
  });

  it('does not present opposite sheet orientations as a single physical tray', () => {
    const c = sharedConfig();
    const incompatible = { ...c, stencilPlacements: { top: { x: 2, y: 18, quarter: 0 as const }, bottom } };
    expect(stencilPlacementStatus(incompatible)).toBe('orientation-mismatch');
    expect(buildScadParams(incompatible).shared_stencil_tray).toBe(false);
    expect(stencilPlacementStatus({ ...incompatible, stencilPlacements: { ...incompatible.stencilPlacements,
      bottom: { ...bottom, stencilFlipped: false } } })).toBe('ready');
  });

  it('rejects crossings and colliding clearance buffers, allowing close but separate cutouts', () => {
    const c = sharedConfig();
    const caseAt = (dy: number) => ({ ...c, stencilPlacements: {
      top: { x: 0, y: dy / 2, quarter: 0 as const }, bottom: { x: 0, y: -dy / 2, quarter: 0 as const },
    } });
    expect(stencilPlacementStatus(caseAt(4))).toBe('pockets-overlap');
    expect(stencilPlacementStatus(caseAt(24.3))).toBe('pockets-overlap');
    expect(stencilPlacementStatus(caseAt(25))).toBe('ready');
  });

  it('accepts distinct irregular slots even when their bounding boxes overlap', () => {
    const c = sharedConfig();
    const points: Array<[number, number]> = [[-8,-8],[8,-8],[8,-4],[-4,-4],[-4,8],[-8,8]];
    const separated = { ...c, pcbSizeX: 16, pcbSizeY: 16, pcbOutlinePoints: points, stencilPlacements: {
      top: { x: 0, y: 0, quarter: 0 as const }, bottom: { x: 5, y: 5, quarter: 0 as const },
    } };
    expect(stencilPlacementStatus(separated)).toBe('ready');
  });

  it('sends both relief plans and sizes the common tray to its deepest cut', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry, { componentReliefEnabled: true });
    store.setStencilPlacements(stencilPlacements);
    const shallow = { id: 'front', shape: 'rect' as const, x: 3, y: 5, width: 8, height: 6, depth: 2 };
    const deep = { ...shallow, id: 'back', depth: 15 };
    store.config.componentReliefRegions = { top: [shallow], bottom: [deep] };
    await nextTick();
    const before = buildScadParams(store.config);
    const minHeight = store.config.pcbThickness + 15 + 1.2;
    expect(before.component_relief_regions).toEqual([shallow]);
    expect(before.component_relief_regions_peer).toEqual([deep]);
    expect(before.insert_height).toBeCloseTo(minHeight);
    expect(effectiveInsertHeight(store.config)).toBeCloseTo(minHeight);
    const change = vi.fn();
    const stop = watchPreviewGeometryChanges(() => store.config, change);
    try {
      store.config.jigPrintSide = 'bottom';
      await nextTick();
      expect(change).not.toHaveBeenCalled();
      store.config.jigPrintSide = 'top';
      await nextTick();
      store.config.componentReliefRegions.bottom = [{ ...deep, y: 7 }];
      await nextTick();
      const after = buildScadParams(store.config);
      expect(change).toHaveBeenCalledTimes(1);
      expect(scadPartHash(before, 'insert')).not.toBe(scadPartHash(after, 'insert'));
      expect(scadPartHash(before, 'base')).toBe(scadPartHash(after, 'base'));
    } finally { stop(); }
  });

  it('invalidates an assembled preview when the other side changes or flips', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    store.setStencilPlacements(stencilPlacements);
    await nextTick();
    const change = vi.fn();
    const stop = watchPreviewGeometryChanges(() => store.config, change);
    try {
      store.setStencilPlacement('bottom', { ...bottom, x: 26 });
      await nextTick();
      expect(change).toHaveBeenCalledTimes(1);
      store.setStencilPlacement('bottom', { ...bottom, x: 26, stencilFlipped: false });
      await nextTick();
      expect(change).toHaveBeenCalledTimes(2);
    } finally { stop(); }
  });

  it('can confirm or cancel one draft without discarding the other', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    store.setStencilPlacements(stencilPlacements);
    await nextTick();
    store.setStencilPlacementDraft('top', { ...top, x: 4 });
    store.setStencilPlacementDraft('bottom', { ...bottom, x: 27 });
    store.setStencilPlacement('top', { ...top, x: 4 });
    expect(store.stencilPlacementDrafts).toEqual({ top: null, bottom: { ...bottom, x: 27 } });
    store.setStencilPlacementDraft('bottom', null);
    expect(store.stencilPlacementHasDrafts).toBe(false);
    expect(store.config.stencilPlacements.bottom).toEqual(bottom);
  });

  it('keeps the shared preview ready when controls repeat or return to a confirmed position', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    store.setStencilPlacements(stencilPlacements);
    await nextTick();
    const baseline = buildScadParams(store.config);
    store.setStencilPlacementDraft('top', { ...top });
    expect(store.stencilPlacementHasDrafts).toBe(false);
    expect(placementExportStatus(store)).toBe('ready');
    store.setStencilPlacementDraft('top', { ...top, quarter: 1 });
    expect(placementExportStatus(store)).toBe('incomplete');
    store.setStencilPlacementDraft('top', { ...top });
    expect(store.stencilPlacementDrafts.top).toBeNull();
    expect(placementExportStatus(store)).toBe('ready');
    expect(buildScadParams(store.config)).toEqual(baseline);
  });

  it('treats offsets from separate sheets as drafts when switching to a single shared sheet', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry, { stencilSharedSheet: false });
    store.setStencilPlacements(stencilPlacements);
    await nextTick();
    store.setSharedStencilSheet(true);
    expect(stencilPlacementStatus(store.config)).toBe('incomplete');
    expect(store.stencilPlacementDrafts).toEqual(stencilPlacements);
    expect(store.config.stencilPlacements).toEqual({ top: null, bottom: null });
  });

  it('requires the old face placements to be reconfirmed after the sheet dimensions change', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    store.setStencilPlacements(stencilPlacements);
    await nextTick();
    store.config.stencilSizeX += 5;
    await nextTick();
    expect(store.config.stencilPlacements).toEqual({ top: null, bottom: null });
  });

  it('restores the confirmed positions when the same physical sheet size is restored', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    store.setStencilPlacements(stencilPlacements);
    const baseline = store.stencilPlacementSourceRevision;
    await nextTick();
    store.confirmStencilSizeReview();
    const initial = buildScadParams(store.config);
    store.config.stencilSizeY = 125;
    await nextTick();
    expect(stencilPlacementStatus(store.config)).toBe('incomplete');
    expect(store.stencilSizeReviewed).toBe(false);
    store.config.stencilSizeY = geometry.stencilSizeY;
    await nextTick();
    expect(store.config.stencilPlacements).toEqual(stencilPlacements);
    expect(store.stencilSizeReviewed).toBe(false);
    expect(store.stencilPlacementSourceRevision).toBe(baseline);
    const restored = buildScadParams(store.config);
    expect(restored.pcb_placement).toEqual(initial.pcb_placement);
    expect(restored.pcb_placement_peer).toEqual(initial.pcb_placement_peer);
  });

  it('keeps photo-confirmed shared geometry through single-station editing and a jig/stencil round trip', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    store.setStencilPlacements(stencilPlacements);
    await nextTick();
    const baseline = store.stencilPlacementSourceRevision;
    store.setSharedStencilSheet(false);
    store.setStencilPlacement('top', { ...top, x: 8 });
    await nextTick();
    store.setMode('stencil');
    await nextTick();
    store.setMode('jig');
    await nextTick();
    store.setSharedStencilSheet(true);
    await nextTick();
    expect(store.config.stencilPlacements).toEqual(stencilPlacements);
    expect(store.stencilPlacementHasDrafts).toBe(false);
    expect(store.stencilPlacementSourceRevision).toBe(baseline);
    store.setSharedStencilSheet(false);
    expect(store.config.stencilPlacements.top?.x).toBe(8);
  });

  it('does not resurrect an undone confirmation by switching arrangement twice', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    await nextTick();
    store.clearParameterHistory();
    store.setStencilPlacements(stencilPlacements);
    await nextTick();
    await store.undo();
    expect(store.config.stencilPlacements).toEqual({ top: null, bottom: null });
    store.setSharedStencilSheet(false);
    store.setSharedStencilSheet(true);
    await nextTick();
    expect(store.config.stencilPlacements).toEqual({ top: null, bottom: null });
  });

  it('invalidates saved placements when reimporting the same filename and when changing the selected scope', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const board = { width: 50, height: 24, center: { x: 0, y: 0 },
      outlinePoints: [[-25, -12], [25, -12], [25, 12], [-25, 12]] as [number, number][], outlineHoles: [] };
    const payload = { filename: 'same-name.zip', isPanel: true, hasPads: false, mode: 'panel' as const,
      variants: { panel: board, single: board } };
    store.applyGerberImport(payload);
    store.setSharedStencilSheet(true);
    store.setStencilPlacements({ top, bottom });
    const first = store.stencilPlacementSourceRevision;
    store.setPanelBoard(0);
    expect(store.stencilPlacementSourceRevision).toBe(first + 1);
    expect(store.config.stencilPlacements).toEqual({ top: null, bottom: null });
    store.setSharedStencilSheet(true);
    store.setStencilPlacements({ top, bottom });
    const second = store.stencilPlacementSourceRevision;
    store.applyGerberImport(payload);
    expect(store.stencilPlacementSourceRevision).toBe(second + 1);
    store.setSharedStencilSheet(true);
    expect(store.config.stencilPlacements).toEqual({ top: null, bottom: null });
    expect(store.stencilPlacementHasDrafts).toBe(false);
  });

  it('keeps a same-size calibration saved across presets, toggling placement, and switching faces', async () => {
    setActivePinia(createPinia());
    const store = useConfigStore();
    const { stencilPlacements, ...geometry } = sharedConfig();
    Object.assign(store.config, geometry);
    store.setStencilPlacements(stencilPlacements);
    const source = store.stencilPlacementSourceRevision;
    await nextTick();
    await store.applyUserSettings({ ...DEFAULT, baseHeight: 5, pcbPocketClearance: .3 });
    store.config.stencilPlacementEnabled = false;
    store.config.jigPrintSide = 'bottom';
    await nextTick();
    store.config.stencilPlacementEnabled = true;
    await nextTick();
    expect(store.config.stencilPlacements).toEqual(stencilPlacements);
    expect(store.stencilPlacementSourceRevision).toBe(source);
    expect(stencilPlacementStatus(store.config)).toBe('ready');
  });
});
