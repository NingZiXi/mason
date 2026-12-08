import { createPinia } from 'pinia';
import { nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { placementExportStatus } from '../export-readiness';
import { reviewStencilSizeForExport } from '../stencil-export-review';
import { useConfigStore } from '../../stores/config';
import { useWorkSessionStore } from '../../stores/work-session';
import { captureModelExportParts, modelExportPlan } from '../model-export';

function setup() {
  const pinia = createPinia();
  return { store: useConfigStore(pinia), session: useWorkSessionStore(pinia) };
}

describe('independent top and bottom fixture settings', () => {
  it('keeps each set of dimensions, hardware, and switches and uses both in one export', async () => {
    const { store } = setup();
    const c = store.config;
    store.setJigPrinting('top', 'separate');
    c.stencilSizeX = 130;
    c.screwSpec = 'M4';
    c.baseHeight = 5;
    c.componentReliefEnabled = true;
    await nextTick();
    store.setJigPrinting('bottom');
    await nextTick();
    expect([c.stencilSizeX, c.baseHeight, c.screwSpec, c.componentReliefEnabled]).toEqual([100, 4, 'M3', false]);
    c.stencilSizeX = 160;
    c.baseHeight = 6;
    await nextTick();
    const parts = captureModelExportParts(c, modelExportPlan('jig', 'stl', true, true, c));
    expect(parts.find(p => p.jigSide === 'top' && p.name === 'base')?.params).toMatchObject({ stencil_size_x: 130, base_height: 5, screw_spec: 'M4' });
    expect(parts.find(p => p.jigSide === 'bottom' && p.name === 'base')?.params).toMatchObject({ stencil_size_x: 160, base_height: 6, screw_spec: 'M3' });
    store.setJigPrinting('top');
    await nextTick();
    expect([c.stencilSizeX, c.baseHeight, c.screwSpec, c.componentReliefEnabled]).toEqual([130, 5, 'M4', true]);
  });

  it('does not dirty an exported job when changing only its viewed side, and undoes an edit without losing the other set', async () => {
    const { store, session } = setup();
    store.setJigPrinting('top', 'separate');
    await nextTick();
    await session.initialize();
    store.config.stencilSizeX = 150;
    await nextTick();
    session.markExported(session.captureExport());
    store.setJigPrinting('bottom');
    expect(session.hasUnexportedChanges).toBe(false);
    await nextTick();
    store.config.stencilSizeX = 170;
    await nextTick();
    await store.undo();
    expect(store.config.jigPrintSide).toBe('bottom');
    expect(store.config.stencilSizeX).toBe(100);
    expect(store.configForJigSide('top').stencilSizeX).toBe(150);
    expect(session.hasUnexportedChanges).toBe(false);
  });

  it('changing the bottom sheet does not invalidate the top sheet placement or size review', async () => {
    const { store } = setup();
    store.setJigPrinting('top', 'separate');
    store.config.stencilPlacementEnabled = true;
    const front = { x: 10, y: 9, quarter: 0 as const }, rear = { x: 5, y: 2, quarter: 2 as const };
    store.setStencilPlacement('top', front);
    store.confirmStencilSizeReview();
    await nextTick();
    store.setJigPrinting('bottom');
    await nextTick();
    expect(store.stencilSizeReviewed).toBe(false);
    expect(store.config.stencilPlacementEnabled).toBe(false);
    store.config.stencilPlacementEnabled = true;
    store.setStencilPlacement('bottom', rear);
    store.confirmStencilSizeReview();
    expect(store.allJigStencilSizesReviewed).toBe(true);
    store.config.stencilSizeX = 140;
    expect(store.config.stencilPlacements).toEqual({ top: front, bottom: null });
    expect(store.allJigStencilSizesReviewed).toBe(false);
    store.setJigPrinting('top');
    expect(store.stencilSizeReviewed).toBe(true);
    expect(store.config.stencilPlacements.top).toEqual(front);
  });

  it('previews a ready fixture even if its peer still needs positioning, but gates the whole export', () => {
    const { store } = setup();
    store.setJigPrinting('bottom', 'separate');
    store.config.stencilPlacementEnabled = true;
    store.setJigPrinting('top');
    expect(placementExportStatus(store, false, true)).toBe('ready');
    expect(placementExportStatus(store)).toBe('incomplete');
    store.setJigPrinting('bottom');
    expect(placementExportStatus(store, false, true)).toBe('incomplete');
  });

  it('reviews both physical sheets with their own dimensions without switching the view', async () => {
    const { store } = setup();
    store.setJigPrinting('bottom', 'separate');
    store.config.stencilSizeX = 145;
    await nextTick();
    const prompt = vi.fn(async () => true);
    expect(await reviewStencilSizeForExport(store, prompt, undefined, 'top')).toBe('ready');
    expect(store.stencilSizeReviewed).toBe(false);
    expect(await reviewStencilSizeForExport(store, prompt, undefined, 'bottom')).toBe('ready');
    expect(prompt.mock.calls).toEqual([[{ x: 100, y: 100 }], [{ x: 145, y: 100 }]]);
    expect(store.allJigStencilSizesReviewed).toBe(true);
    expect(store.config.jigPrintSide).toBe('bottom');
  });

  it('keeps fixture settings and poses when temporarily viewing the shared-sheet setup', async () => {
    const { store } = setup();
    store.setJigPrinting('top', 'separate');
    store.config.stencilPlacementEnabled = true;
    const front = { x: 10, y: 9, quarter: 0 as const }, rear = { x: 5, y: 2, quarter: 2 as const };
    store.setStencilPlacement('top', front);
    await nextTick();
    store.setJigPrinting('bottom');
    store.config.stencilSizeX = 145;
    store.config.stencilPlacementEnabled = true;
    store.setStencilPlacement('bottom', rear);
    await nextTick();
    store.setSharedStencilSheet(true);
    expect(store.config.stencilPlacements).toEqual({ top: null, bottom: null });
    store.setSharedStencilSheet(false);
    expect(store.config.stencilPlacements).toEqual({ top: front, bottom: rear });
    store.setJigPrinting('top', 'single');
    expect(store.config.stencilSizeX).toBe(100);
    expect(store.config.stencilPlacements.top).toEqual(front);
  });

  it('restores the settings and poses last used by each dual jig layout', async () => {
    const { store } = setup();
    const independent = { x: 3, y: 2, quarter: 0 as const };
    const reversible = { x: 6, y: 4, quarter: 0 as const };
    store.setJigPrinting('top', 'separate');
    store.config.stencilSizeX = 130;
    store.config.stencilPlacementEnabled = true;
    store.setStencilPlacement('top', independent);
    await nextTick();
    store.setJigPrinting('bottom');
    store.config.stencilSizeX = 160;
    await nextTick();

    store.setJigPrinting('top', 'reversible');
    store.config.stencilSizeX = 145;
    store.config.screwSpec = 'M4';
    store.setStencilPlacement('top', reversible);
    await nextTick();

    store.setJigPrinting('top', 'separate');
    expect(store.config.stencilSizeX).toBe(130);
    expect(store.configForJigSide('bottom').stencilSizeX).toBe(160);
    expect(store.config.stencilPlacements.top).toEqual(independent);
    await nextTick();

    store.setJigPrinting('bottom', 'reversible');
    expect(store.config.stencilSizeX).toBe(145);
    expect(store.config.screwSpec).toBe('M4');
    expect(store.config.stencilPlacements.top).toEqual(reversible);
  });

  it('keeps same-size placements separate across layouts, even when one is unconfirmed', () => {
    const { store } = setup();
    const independent = { x: 3, y: 2, quarter: 0 as const };
    store.setJigPrinting('top', 'separate');
    store.config.stencilPlacementEnabled = true;
    store.setStencilPlacement('top', independent);
    store.setJigPrinting('top', 'reversible');
    store.setStencilPlacement('top', null);
    store.setJigPrinting('top', 'separate');
    expect(store.config.stencilPlacements.top).toEqual(independent);
    store.setJigPrinting('top', 'reversible');
    expect(store.config.stencilPlacements.top).toBeNull();

    store.setJigPrinting('bottom', 'single');
    store.setStencilPlacement('bottom', { x: 7, y: 4, quarter: 0 });
    store.setJigPrinting('bottom', 'separate');
    expect(store.config.stencilPlacements).toEqual({ top: independent, bottom: null });
  });

});
