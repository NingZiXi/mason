import { nextTick, reactive } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT, type AppConfig } from '../../stores/config';
import type { ComponentReliefRegion } from '../component-relief';
import { buildScadParams, modelParamsHash, previewPartParams, scadPartHash } from '../model-params';
import { captureModelExportParts, modelExportPlan } from '../model-export';
import { createPreviewParameterCache, watchPreviewGeometryChanges } from '../preview-params';

const antenna: ComponentReliefRegion = {
  id: 'antenna', shape: 'polygon', x: 24, y: 3, width: 6, height: 4, depth: 3,
  points: [[21, 1], [27, 1], [27, 5], [21, 5]],
};
const config = (regions: AppConfig['componentReliefRegions']) => reactive<AppConfig>({
  ...DEFAULT, appMode: 'jig', pcbSizeX: 50, pcbSizeY: 24, componentReliefEnabled: true,
  componentReliefRegions: regions, pcbOutlinePoints: [[-25, -12], [25, -12], [25, 12], [-25, 12]],
  pcbOutlineHoles: [], stencilPadsTop: [], stencilPadsBottom: [],
});

describe('board-edge clearance parameters', () => {
  it('invalidates only the tray and keeps missing and explicit false equivalent', async () => {
    const c = config({ top: [{ ...antenna }], bottom: [] });
    const cache = createPreviewParameterCache(() => c);
    const changed = vi.fn();
    const stop = watchPreviewGeometryChanges(() => c, changed);
    const before = JSON.parse(JSON.stringify(cache.params())) as ReturnType<typeof buildScadParams>;
    const previousHash = modelParamsHash(c);
    try {
      c.componentReliefRegions.top[0].overhang = false;
      await nextTick();
      expect(changed).not.toHaveBeenCalled();
      expect(cache.hash()).toBe(previousHash);
      expect(cache.partHash('insert')).toBe(scadPartHash(before, 'insert'));

      c.componentReliefRegions.top[0].overhang = true;
      await nextTick();
      const params = cache.params();
      expect(changed).toHaveBeenCalledOnce();
      expect(cache.hash()).not.toBe(previousHash);
      expect(cache.partHash('insert')).not.toBe(scadPartHash(before, 'insert'));
      expect(cache.partHash('insert', before)).toBe(scadPartHash(before, 'insert'));
      for (const part of ['base', 'cover', 'stencil_top', 'stencil_bottom']) {
        expect(cache.partHash(part)).toBe(scadPartHash(before, part));
      }
      expect(previewPartParams(params, 'insert').component_relief_regions).toEqual([{ ...antenna, overhang: true }]);
    } finally { stop(); }
  });

  it('keeps the peer face flag and canonical polygon coordinates in shared-tray preview and model params', () => {
    const c = config({ top: [{ ...antenna }], bottom: [{ ...antenna, overhang: true }] });
    Object.assign(c, {
      jigPrintSide: 'bottom', stencilPlacementEnabled: true, stencilSharedSheet: true,
      stencilSizeX: 120, stencilSizeY: 120,
      stencilPlacements: { top: { x: 0, y: 25, quarter: 2 }, bottom: { x: -28, y: -20, quarter: 1 } },
    });
    const params = buildScadParams(c);
    expect(params.shared_stencil_tray).toBe(true);
    expect(params.jig_print_side).toBe('top');
    expect(params.pcb_placement_peer).toMatchObject({ x: -28, y: -20, quarter: 1 });
    expect(params.component_relief_regions).toEqual([antenna]);
    expect(params.component_relief_regions_peer).toEqual([{ ...antenna, overhang: true }]);
    expect(previewPartParams(params, 'insert').component_relief_regions_peer).toEqual(params.component_relief_regions_peer);
    const parts = captureModelExportParts(c, modelExportPlan('jig', 'step', false, false));
    const exportedTray = parts.find(part => part.name === 'insert')!.params;
    delete c.componentReliefRegions.bottom[0].overhang;
    const clipped = buildScadParams(c);
    expect(exportedTray.component_relief_regions_peer).toEqual([{ ...antenna, overhang: true }]);
    expect(scadPartHash(exportedTray, 'insert')).not.toBe(scadPartHash(clipped, 'insert'));
    expect(scadPartHash(exportedTray, 'base')).toBe(scadPartHash(clipped, 'base'));
  });
});
