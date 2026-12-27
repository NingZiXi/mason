import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { DEFAULT, useConfigStore, type AppConfig } from '../../stores/config';
import { buildScadParams, modelParamsHash, scadPartHash } from '../model-params';
import { readPresetSettings } from '../config-presets';

beforeEach(() => setActivePinia(createPinia()));

const config = (changes: Partial<AppConfig> = {}): AppConfig => ({ ...DEFAULT, appMode: 'stencil', stencilFlatSheet: true,
  flatSheetSizeX: 120, flatSheetSizeY: 90, ...changes });
const board = (width: number, height: number) => {
  const variant = { outlinePoints: [[0, 0], [width, 0], [width, height], [0, height]] as [number, number][],
    outlineHoles: [], topPads: [], bottomPads: [], width, height };
  return { filename: 'board.GKO', isPanel: false, panelGrid: null, hasPads: true, mode: 'single' as const,
    variants: { panel: variant, single: variant } } as unknown as Parameters<ReturnType<typeof useConfigStore>['applyGerberImport']>[0];
};

describe('frameless stencil sheet', () => {
  it('sends its own size only while a frameless stencil is made', () => {
    expect(buildScadParams(config())).toMatchObject({ stencil_flat_sheet: true, stencil_sheet_x: 120, stencil_sheet_y: 90 });
    expect(buildScadParams(config({ stencilFlatSheet: false }))).not.toHaveProperty('stencil_flat_sheet');
    expect(buildScadParams(config({ appMode: 'jig' }))).not.toHaveProperty('stencil_flat_sheet');
  });

  it('is independent of the jig stencil size and position', async () => {
    const jig = config({ stencilSizeX: 200, stencilPlacementEnabled: true,
      stencilPlacements: { top: { x: 9, y: 4, quarter: 1 }, bottom: null } });
    expect(buildScadParams(jig)).toMatchObject({ stencil_sheet_x: 120, stencil_sheet_y: 90 });
    const store = useConfigStore();
    store.config.stencilSizeX = 180;
    await nextTick();
    expect(store.config.flatSheetSizeX).toBe(100);
    store.config.flatSheetSizeX = 150;
    await nextTick();
    expect(store.config.stencilSizeX).toBe(180);
  });

  it('refreshes the preview when its size changes', () => {
    const resized = config({ flatSheetSizeX: 130 });
    expect(modelParamsHash(resized)).not.toBe(modelParamsHash(config()));
    expect(scadPartHash(buildScadParams(resized), 'stencil_top')).not.toBe(scadPartHash(buildScadParams(config()), 'stencil_top'));
  });

  it('makes room for an imported board, then leaves the size to the user', async () => {
    const store = useConfigStore();
    store.applyGerberImport(board(133, 60));
    await nextTick();
    expect([store.config.flatSheetSizeX, store.config.flatSheetSizeY]).toEqual([160, 100]);
    store.config.flatSheetSizeX = 135;
    await nextTick();
    expect(store.config.flatSheetSizeX).toBe(135);
  });

  it('undoes a size change', async () => {
    const store = useConfigStore();
    await nextTick();
    store.clearParameterHistory();
    store.config.flatSheetSizeX = 140;
    await nextTick();
    await store.undo();
    expect(store.config.flatSheetSizeX).toBe(100);
  });

  it('is saved with presets and stays off for older ones', () => {
    expect(readPresetSettings({ stencilFlatSheet: true }, DEFAULT).stencilFlatSheet).toBe(true);
    expect(readPresetSettings({}, DEFAULT).stencilFlatSheet).toBe(false);
  });
});
