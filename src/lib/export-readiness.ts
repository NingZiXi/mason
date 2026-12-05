import type { AppConfig } from '../stores/config';
import type { ModelExportPart } from './model-export';
import { activeReliefRegions } from './component-relief';
import { activeBoardPlacement, sharedStencilSheetActive, stencilPlacementStatus, type StencilPlacementStatus } from './stencil-placement';

export type PlacementExportStatus = StencilPlacementStatus | 'photo-size-changed';

/** Recheck synchronously after the last dialog: native file drops can start
 * while a confirmation is open, before the current geometry is replaced. */
export function exportReadiness(source: {
  gerberImporting: boolean;
  gerberOutlineSource: 'gerber' | 'pads-bounds' | null;
  outlineEstimateReviewed: boolean;
  stencilSizeReviewed: boolean;
  stencilPlacementHasDrafts?: boolean;
  config: AppConfig;
}, hasData: boolean, photoSizeMismatch = false): PlacementExportStatus | 'importing' | 'empty' | 'outline' | 'sheet' {
  if (source.gerberImporting) return 'importing';
  if (!hasData) return 'empty';
  if (source.gerberOutlineSource === 'pads-bounds' && !source.outlineEstimateReviewed) return 'outline';
  if (source.config.appMode === 'jig' && !source.stencilSizeReviewed) return 'sheet';
  return placementExportStatus(source, photoSizeMismatch);
}

/** Pending offsets in either editing panel take precedence over saved poses. */
export function placementExportStatus(source: { config: AppConfig; stencilPlacementHasDrafts?: boolean },
  photoSizeMismatch = false): PlacementExportStatus {
  const { config } = source;
  const shared = sharedStencilSheetActive(config);
  const status = source.stencilPlacementHasDrafts && shared ? 'incomplete' : stencilPlacementStatus(config);
  // A changed size has no confirmation until the user calibrates again or
  // explicitly sets a new position. Do not silently use a centred fallback.
  if (photoSizeMismatch && config.appMode === 'jig' && config.stencilPlacementEnabled
    && (shared ? status === 'incomplete' : !activeBoardPlacement(config))) return 'photo-size-changed';
  return status;
}

/** One slot may print onto an unpopulated underside. With relief enabled,
 * an empty plan for the entire tray still requires a relief or turning it off. */
export function jigReliefReady(config: AppConfig): boolean {
  if (config.appMode !== 'jig' || !config.componentReliefEnabled) return true;
  if (!sharedStencilSheetActive(config)) return activeReliefRegions(config).length > 0;
  return config.componentReliefRegions.top.length > 0 || config.componentReliefRegions.bottom.length > 0;
}

/** CAD checks the same physical tray, including collisions and support for
 * both pockets, before opening the export transaction. */
export async function firstInvalidJigTray(
  parts: readonly (Pick<ModelExportPart, 'name' | 'rust'> & { params: Record<string, unknown> })[],
  validate: (params: Record<string, unknown>) => Promise<{ valid: boolean; error?: string }>,
  active: () => boolean = () => true,
): Promise<{ part: ModelExportPart['name']; error?: string } | null> {
  const tray = parts.find(part => part.rust === 'pcb_insert');
  if (!tray || !active()) return null;
  const result = await validate(tray.params);
  return active() && !result.valid ? { part: tray.name, error: result.error } : null;
}
