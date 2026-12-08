import type { AppConfig } from '../stores/config';
import { exportsBothJigSides, isSeparateJig, jigConfigForSide } from './jig-printing';
import type { ModelExportPart } from './model-export';
import { activeReliefRegions, type JigPrintSide } from './component-relief';
import { activeBoardPlacement, sharedStencilSheetActive, stencilPlacementStatus, isValidPlacement, STENCIL_SIDES, type StencilPlacementStatus } from './stencil-placement';

export type PlacementExportStatus = StencilPlacementStatus | 'photo-size-changed';

/** Recheck synchronously after the last dialog: native file drops can start
 * while a confirmation is open, before the current geometry is replaced. */
export function exportReadiness(source: {
  gerberImporting: boolean;
  gerberOutlineSource: 'gerber' | 'pads-bounds' | null;
  outlineEstimateReviewed: boolean;
  stencilSizeReviewed: boolean;
  allJigStencilSizesReviewed?: boolean;
  stencilPlacementHasDrafts?: boolean;
  config: AppConfig;
}, hasData: boolean, photoSizeMismatch = false): PlacementExportStatus | 'importing' | 'empty' | 'outline' | 'sheet' {
  if (source.gerberImporting) return 'importing';
  if (!hasData) return 'empty';
  if (source.gerberOutlineSource === 'pads-bounds' && !source.outlineEstimateReviewed) return 'outline';
  if (source.config.appMode === 'jig' && !(source.allJigStencilSizesReviewed ?? source.stencilSizeReviewed)) return 'sheet';
  return placementExportStatus(source, photoSizeMismatch);
}

/** Pending offsets in either editing panel take precedence over saved poses. */
export function placementExportStatus(source: { config: AppConfig; stencilPlacementHasDrafts?: boolean },
  photoSizeMismatch = false, activeFixtureOnly = false): PlacementExportStatus {
  const { config } = source;
  if (isSeparateJig(config)) {
    const selected = fixturePlacementStatus(config, photoSizeMismatch);
    if (activeFixtureOnly || selected !== 'ready') return selected;
    return fixturePlacementStatus(jigConfigForSide(config, config.jigPrintSide === 'top' ? 'bottom' : 'top'));
  }
  const shared = sharedStencilSheetActive(config);
  const multi = exportsBothJigSides(config);
  let status = source.stencilPlacementHasDrafts && shared ? 'incomplete' : stencilPlacementStatus(config);
  if (multi && status === 'ready') status = stencilPlacementStatus({ ...config, jigPrintSide: config.jigPrintSide === 'top' ? 'bottom' : 'top' });
  if (multi && config.stencilPlacementEnabled && STENCIL_SIDES.some(side => !isValidPlacement(config.stencilPlacements[side])) && status === 'ready') status = 'incomplete';
  // A changed size has no confirmation until the user calibrates again or
  // explicitly sets a new position. Do not silently use a centred fallback.
  if (photoSizeMismatch && config.appMode === 'jig' && config.stencilPlacementEnabled
    && (shared || multi ? status === 'incomplete' : !activeBoardPlacement(config))) return 'photo-size-changed';
  return status;
}

export function fixturePlacementStatus(config: AppConfig, photoSizeMismatch = false): PlacementExportStatus {
  if (config.stencilPlacementEnabled && !activeBoardPlacement(config)) return photoSizeMismatch ? 'photo-size-changed' : 'incomplete';
  return stencilPlacementStatus(config);
}

/** One slot may print onto an unpopulated underside. With relief enabled,
 * an empty plan for the entire tray still requires a relief or turning it off. */
export function missingJigRelief(config: AppConfig): JigPrintSide | 'shared' | null {
  if (config.appMode !== 'jig') return null;
  if (isSeparateJig(config)) {
    return STENCIL_SIDES.find(side => {
      const fixture = jigConfigForSide(config, side);
      return fixture.componentReliefEnabled && !activeReliefRegions(fixture).length;
    }) ?? null;
  }
  if (!config.componentReliefEnabled) return null;
  if (sharedStencilSheetActive(config) || exportsBothJigSides(config)) {
    return config.componentReliefRegions.top.length || config.componentReliefRegions.bottom.length ? null : 'shared';
  }
  return activeReliefRegions(config).length ? null : config.jigPrintSide;
}

/** CAD checks the same physical tray, including collisions and support for
 * both pockets, before opening the export transaction. */
export async function firstInvalidJigTray(
  parts: readonly (Pick<ModelExportPart, 'name' | 'rust' | 'jigSide'> & { params: Record<string, unknown> })[],
  validate: (params: Record<string, unknown>) => Promise<{ valid: boolean; error?: string }>,
  active: () => boolean = () => true,
): Promise<{ part: ModelExportPart['name']; side?: ModelExportPart['jigSide']; error?: string } | null> {
  for (const tray of parts) {
    if (!active()) return null;
    if (tray.rust !== 'pcb_insert') continue;
    const result = await validate(tray.params);
    if (active() && !result.valid) return { part: tray.name, ...(tray.jigSide ? { side: tray.jigSide } : {}), error: result.error };
  }
  return null;
}
