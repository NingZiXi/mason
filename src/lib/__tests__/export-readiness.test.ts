import { describe, expect, it, vi } from 'vitest';
import { DEFAULT, type AppConfig } from '../../stores/config';
import { exportReadiness, firstInvalidJigTray, jigReliefReady } from '../export-readiness';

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

  it('ignores the shared sheet toggle when exporting a printable PCB stencil', () => {
    expect(exportReadiness(verifiedSource({ appMode: 'stencil' }), true)).toBe('ready');
  });
});

describe('jig tray preflight before opening an export transaction', () => {
  it('returns the failing tray, including inactive-face support failures', async () => {
    const validate = vi.fn(async (params: Record<string, unknown>) => params.jig_print_side === 'top'
      ? { valid: true } : { valid: false, error: 'No board support left' });
    const trays = [
      { name: 'insert_top' as const, rust: 'pcb_insert', params: { jig_print_side: 'top' } },
      { name: 'insert_bottom' as const, rust: 'pcb_insert', params: { jig_print_side: 'bottom' } },
    ];
    expect(await firstInvalidJigTray(trays, validate)).toEqual({ part: 'insert_bottom', error: 'No board support left' });
    expect(validate).toHaveBeenNthCalledWith(1, trays[0].params);
    expect(validate).toHaveBeenNthCalledWith(2, trays[1].params);
  });

  it('allows cancelling a stale validation without queuing work for another face', async () => {
    let current = true;
    const validate = vi.fn(async () => { current = false; return { valid: true }; });
    expect(await firstInvalidJigTray([
      { name: 'insert_top', rust: 'pcb_insert', params: { jig_print_side: 'top' } },
      { name: 'insert_bottom', rust: 'pcb_insert', params: { jig_print_side: 'bottom' } },
    ], validate, () => current)).toBeNull();
    expect(validate).toHaveBeenCalledOnce();
  });
});

describe('component relief requirements for export', () => {
  it('requires a relief plan when requested, while allowing a bare first face in a shared stencil set', () => {
    const source = verifiedSource({ componentReliefEnabled: true, componentReliefRegions: { top: [], bottom: [] } });
    expect(jigReliefReady(source.config)).toBe(false);
    source.config.componentReliefRegions.bottom.push({ id: 'opamp', shape: 'rect', x: 0, y: 0, width: 4, height: 2 });
    expect(jigReliefReady(source.config)).toBe(true);
    source.config.stencilSharedSheet = false;
    expect(jigReliefReady(source.config)).toBe(false);
    source.config.jigPrintSide = 'bottom';
    expect(jigReliefReady(source.config)).toBe(true);
  });
});
