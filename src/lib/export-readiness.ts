import type { AppConfig } from '../stores/config';
import type { ModelExportPart } from './model-export';
import { activeReliefRegions } from './component-relief';
import { sharedStencilSheetActive, stencilPlacementStatus, type StencilPlacementStatus } from './stencil-placement';

/** Recheck synchronously after the last dialog: native file drops can start
 * while a confirmation is open, before the current geometry is replaced. */
export function exportReadiness(source: {
  gerberImporting: boolean;
  gerberOutlineSource: 'gerber' | 'pads-bounds' | null;
  outlineEstimateReviewed: boolean;
  stencilSizeReviewed: boolean;
  stencilPlacementHasDrafts?: boolean;
  config: AppConfig;
}, hasData: boolean): StencilPlacementStatus | 'importing' | 'empty' | 'outline' | 'sheet' {
  if (source.gerberImporting) return 'importing';
  if (!hasData) return 'empty';
  if (source.gerberOutlineSource === 'pads-bounds' && !source.outlineEstimateReviewed) return 'outline';
  if (source.config.appMode === 'jig' && !source.stencilSizeReviewed) return 'sheet';
  return placementExportStatus(source);
}

/** Pending offsets in either editing panel take precedence over saved poses. */
export function placementExportStatus(source: { config: AppConfig; stencilPlacementHasDrafts?: boolean }): StencilPlacementStatus {
  return source.stencilPlacementHasDrafts && sharedStencilSheetActive(source.config)
    ? 'incomplete' : stencilPlacementStatus(source.config);
}

/** For a shared sheet, either face may print onto an unpopulated underside.
 * A bare tray is valid next to a relief tray, but an enabled empty plan on both
 * faces still requires the user to add a relief or turn the feature off. */
export function jigReliefReady(config: AppConfig): boolean {
  if (config.appMode !== 'jig' || !config.componentReliefEnabled) return true;
  if (!sharedStencilSheetActive(config)) return activeReliefRegions(config).length > 0;
  return config.componentReliefRegions.top.length > 0 || config.componentReliefRegions.bottom.length > 0;
}

/** CAD checks actual pocket and support geometry for each saved face. Stop
 * before starting another worker request if the export snapshot became stale. */
export async function firstInvalidJigTray(
  parts: readonly (Pick<ModelExportPart, 'name' | 'rust'> & { params: Record<string, unknown> })[],
  validate: (params: Record<string, unknown>) => Promise<{ valid: boolean; error?: string }>,
  active: () => boolean = () => true,
): Promise<{ part: ModelExportPart['name']; error?: string } | null> {
  for (const part of parts) {
    if (part.rust !== 'pcb_insert') continue;
    if (!active()) return null;
    const result = await validate(part.params);
    if (!active()) return null;
    if (!result.valid) return { part: part.name, error: result.error };
  }
  return null;
}
