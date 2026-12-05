import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { buildScadParams, scadPartHash } from '../model-params';
import { watchPreviewGeometryChanges } from '../preview-params';
import { DEFAULT, platterHalfXY, useConfigStore } from '../../stores/config';
import { sharedSlotProfile, stencilPlacementStatus, suggestedSharedWindowGap, type BoardPlacement } from '../stencil-placement';

const top: BoardPlacement = { x: 2, y: 18, quarter: 0 };
const bottom: BoardPlacement = { x: 25, y: -8, quarter: 1, stencilFlipped: true };
const sharedConfig = () => ({ ...DEFAULT, pcbSizeX: 50, pcbSizeY: 24,
  stencilSizeX: 100, stencilSizeY: 90, stencilLip: 20, pcbOutlinePoints: [],
  stencilPlacementEnabled: true, stencilSharedSheet: true,
  stencilPlacements: { top, bottom } });

describe('two printing faces on one metal stencil', () => {
  it('uses the greatest reach of either tray for both frame windows', () => {
    const c = sharedConfig();
    const front = platterHalfXY({ ...c, jigPrintSide: 'top' });
    const rear = platterHalfXY({ ...c, jigPrintSide: 'bottom' });
    // Mirrors the Python geometry test: allowance for the bevel plus a continuous slot wall.
    expect(front.hx).toBeCloseTo(39.44835, 5);
    expect(front.hy).toBeCloseTo(35.44835, 5);
    expect(rear).toEqual(front);
  });

  it('requires the true bevel contact area as well as an intact wall around the slot', () => {
    const c = { ...sharedConfig(), stencilSizeX: 100, stencilSizeY: 90, stencilLip: 2.3 };
    expect(stencilPlacementStatus(c)).toBe('not-enough-grip');
    expect(stencilPlacementStatus({ ...c, stencilLip: 2.6 })).toBe('ready');
    expect(stencilPlacementStatus({ ...c, stencilLip: 20,
      stencilPlacements: { top, bottom: { ...bottom, y: -19 } } })).toBe('not-enough-grip');
  });

  it('requires the user to accept a smaller window gap for a near-edge shared sheet', () => {
    const config = { ...sharedConfig(), stencilSizeY: 100, stencilLip: 8, windowGap: .5,
      stencilPlacements: { top: { x: -.06, y: -35.95, quarter: 2 as const }, bottom } };
    expect(stencilPlacementStatus(config)).toBe('not-enough-grip');
    expect(suggestedSharedWindowGap(config)).toBe(.4);
    expect(config.windowGap).toBe(.5);
    const accepted = { ...config, windowGap: .4 };
    expect(sharedSlotProfile(accepted)).toEqual({ compact: true, rim: .4 });
    expect(stencilPlacementStatus(accepted)).toBe('ready');
    expect(platterHalfXY(accepted).hy).toBeCloseTo(48.55);
  });

  it('passes opposing positions to CAD and keeps each tray keyed to its face', () => {
    const c = sharedConfig();
    const front = buildScadParams({ ...c, jigPrintSide: 'top' });
    const rear = buildScadParams({ ...c, jigPrintSide: 'bottom' });
    expect(front).toMatchObject({ pcb_placement: top, pcb_placement_peer: { x: 25, y: -8, quarter: 1 } });
    expect(rear).toMatchObject({ jig_print_side: 'bottom', pcb_placement_peer: top });
    expect(scadPartHash(front, 'insert')).not.toBe(scadPartHash(rear, 'insert'));
    expect(scadPartHash(front, 'base')).toBe(scadPartHash(rear, 'base'));
    expect(scadPartHash(front, 'cover')).toBe(scadPartHash(rear, 'cover'));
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
});
