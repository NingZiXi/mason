import { describe, expect, it, vi } from 'vitest';
import { DEFAULT, useConfigStore, type AppConfig } from '../../stores/config';
import { createPinia } from 'pinia';
import { exportReadiness, firstInvalidJigTray, missingJigRelief } from '../export-readiness';

function verifiedSource(changes: Partial<AppConfig> = {}) {
  return {
    gerberImporting: false,
    gerberOutlineSource: 'gerber' as const,
    outlineEstimateReviewed: true,
    stencilSizeReviewed: true,
    config: { ...DEFAULT, pcbSizeX: 50, pcbSizeY: 24, stencilSizeX: 100, stencilSizeY: 100,
      stencilPlacementEnabled: true, stencilSharedSheet: true, stencilPlacements: {
        top: { x: 0, y: 22, quarter: 0 as const }, bottom: null,
      }, ...changes },
  };
}

describe('shared sheet export readiness', () => {
  it('requires confirmation of both faces before allowing an export', () => {
    expect(exportReadiness(verifiedSource(), true)).toBe('incomplete');
    expect(exportReadiness(verifiedSource({ stencilPlacements: {
      top: { x: 0, y: 22, quarter: 0 }, bottom: { x: 0, y: -22, quarter: 2 },
    } }), true)).toBe('ready');
  });

  it('rejects a confirmed inactive face when the common frame no longer grips the sheet', () => {
    expect(exportReadiness(verifiedSource({ jigPrintSide: 'top', stencilPlacements: {
      top: { x: 0, y: 22, quarter: 0 }, bottom: { x: 0, y: -37.9, quarter: 2 },
    } }), true)).toBe('not-enough-grip');
  });

  it('blocks a pending edit even with two previously confirmed placements', () => {
    const source = verifiedSource({ stencilPlacements: {
      top: { x: 0, y: 22, quarter: 0 }, bottom: { x: 0, y: -22, quarter: 2 },
    } });
    expect(exportReadiness({ ...source, stencilPlacementHasDrafts: true }, true)).toBe('incomplete');
  });

  it('does not fall back to a centred single-pocket export when its photo refers to another size', () => {
    const source = verifiedSource({ stencilSharedSheet: false, stencilPlacements: { top: null, bottom: null } });
    expect(exportReadiness(source, true, true)).toBe('photo-size-changed');
    const manuallyPlaced = verifiedSource({ stencilSharedSheet: false });
    expect(exportReadiness(manuallyPlaced, true, true)).toBe('ready');
    expect(exportReadiness(verifiedSource(), true, true)).toBe('photo-size-changed');
  });

  it('ignores the shared sheet toggle when exporting a printable PCB stencil', () => {
    expect(exportReadiness(verifiedSource({ appMode: 'stencil' }), true)).toBe('ready');
  });
});

describe('jig tray preflight before opening an export transaction', () => {
  it('validates both pockets in a single manufacturing request using the same parameters as export', async () => {
    const validate = vi.fn(async () => ({ valid: false, error: 'No wall between the two PCB pockets' }));
    const sharedTray = { shared_stencil_tray: true, jig_print_side: 'top',
      pcb_placement: { x: 0, y: 22, quarter: 0 }, pcb_placement_peer: { x: 0, y: -22, quarter: 2 } };
    const parts = [
      { name: 'base' as const, rust: 'base', params: sharedTray },
      { name: 'insert' as const, rust: 'pcb_insert', params: sharedTray },
      { name: 'cover' as const, rust: 'top_cover', params: sharedTray },
    ];
    expect(await firstInvalidJigTray(parts, validate)).toEqual({ part: 'insert', error: 'No wall between the two PCB pockets' });
    expect(validate).toHaveBeenCalledOnce();
    expect(validate).toHaveBeenCalledWith(sharedTray);
  });

  it('checks the second independent tray before letting either set export', async () => {
    const validate = vi.fn(async (params: Record<string, unknown>) => ({ valid: params.jig_print_side === 'top' }));
    expect(await firstInvalidJigTray([
      { name: 'insert', rust: 'pcb_insert', jigSide: 'top', params: { jig_print_side: 'top' } },
      { name: 'insert', rust: 'pcb_insert', jigSide: 'bottom', params: { jig_print_side: 'bottom' } },
    ], validate)).toMatchObject({ part: 'insert', side: 'bottom' });
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('ignores a validation result if the export snapshot becomes stale', async () => {
    let current = true;
    const validate = vi.fn(async () => { current = false; return { valid: false, error: 'stale error' }; });
    expect(await firstInvalidJigTray([
      { name: 'insert', rust: 'pcb_insert', params: { shared_stencil_tray: true } },
    ], validate, () => current)).toBeNull();
    expect(validate).toHaveBeenCalledOnce();
  });
});

describe('component relief requirements for export', () => {
  it('requires a relief region for each independent fixture that enables relief', () => {
    const store = useConfigStore(createPinia());
    store.setJigPrinting('bottom', 'separate');
    store.config.componentReliefEnabled = true;
    store.setJigPrinting('top');
    store.setComponentReliefRegions([{ id: 'opamp', shape: 'rect', x: 0, y: 0, width: 4, height: 2 }]);

    expect(missingJigRelief(store.config)).toBe('bottom');
    store.setJigPrinting('bottom');
    expect(missingJigRelief(store.config)).toBe('bottom');
    store.setComponentReliefRegions([{ id: 'usb', shape: 'rect', x: 0, y: 0, width: 5, height: 3 }]);
    expect(missingJigRelief(store.config)).toBeNull();
  });

  it('requires a relief plan when requested, while allowing an unpopulated underside in either shared tray slot', () => {
    const source = verifiedSource({ componentReliefEnabled: true, componentReliefRegions: { top: [], bottom: [] } });
    expect(missingJigRelief(source.config)).toBe('shared');
    source.config.componentReliefRegions.bottom.push({ id: 'opamp', shape: 'rect', x: 0, y: 0, width: 4, height: 2 });
    expect(missingJigRelief(source.config)).toBeNull();
    source.config.stencilSharedSheet = false;
    expect(missingJigRelief(source.config)).toBe('top');
    source.config.jigPrintSide = 'bottom';
    expect(missingJigRelief(source.config)).toBeNull();
  });
});
