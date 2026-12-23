import type { AppConfig } from '../stores/config';
import type { JigPrintSide } from './component-relief';
import { exportsBothJigSides, isReversibleJig, jigConfigForSide } from './jig-printing';
import { buildScadParams, previewPartParams } from './model-params';

type Invoke = <T>(command: string, args?: Record<string, unknown> | ArrayBuffer,
  options?: { headers: Record<string, string> }) => Promise<T>;

export type ModelPartName = 'base' | 'insert' | 'cover' | 'stencil_top' | 'stencil_bottom';
export type ModelExportFormat = 'stl' | 'step' | 'dxf';

export interface ModelExportPart {
  /** UI part identifier, used to translate errors and progress labels. */
  name: ModelPartName;
  rust: string;
  filename: string;
  jigSide?: JigPrintSide | 'shared';
  params?: Record<string, unknown>;
  bytes?: ArrayBuffer;
}

/** The confirmation and the writer use the same ordered list, independent of the visible tab. */
export function modelExportPlan(mode: 'jig' | 'stencil', fmt: ModelExportFormat, hasTop: boolean, hasBottom: boolean,
  jig?: Pick<AppConfig, 'appMode' | 'jigTrayMode' | 'stencilSharedSheet' | 'stencilPlacementEnabled'>): ModelExportPart[] {
  if (fmt === 'dxf' && mode !== 'stencil') {
    throw new Error('DXF export is only available for PCB stencils');
  }
  if (mode === 'jig') {
    if (jig && exportsBothJigSides(jig)) {
      const reversible = isReversibleJig(jig);
      const parts = (['top', 'bottom'] as const).flatMap(jigSide => [
        { name: 'base' as const, rust: 'base', filename: `jig_${jigSide}_base.${fmt}`, jigSide },
        ...(!reversible ? [{ name: 'insert' as const, rust: 'pcb_insert', filename: `jig_${jigSide}_pcb_insert.${fmt}`, jigSide }] : []),
        { name: 'cover' as const, rust: 'top_cover', filename: `jig_${jigSide}_top_cover.${fmt}`, jigSide },
      ]);
      return reversible ? [...parts, { name: 'insert', rust: 'pcb_insert', filename: `jig_shared_pcb_insert.${fmt}`, jigSide: 'shared' }] : parts;
    }
    return [
      { name: 'base', rust: 'base', filename: `jig_base.${fmt}` },
      { name: 'insert', rust: 'pcb_insert', filename: `jig_pcb_insert.${fmt}` },
      { name: 'cover', rust: 'top_cover', filename: `jig_top_cover.${fmt}` },
    ];
  }
  const parts: ModelExportPart[] = [];
  if (hasTop || !hasBottom) parts.push({ name: 'stencil_top', rust: 'stencil_top', filename: `stencil_top.${fmt}` });
  if (hasBottom) parts.push({ name: 'stencil_bottom', rust: 'stencil_bottom', filename: `stencil_bottom.${fmt}` });
  return parts;
}

type ExportParams = ReturnType<typeof buildScadParams>;
type CapturedModelExportPart = ModelExportPart & { params: ExportParams };

/** Freeze the geometry shared by the validation, cache lookup and file writes.
 * A two-pocket tray already contains both faces in its model parameters. */
export function captureModelExportParts(config: AppConfig, plan: readonly ModelExportPart[],
  cachedPart?: (part: ModelPartName, params: ExportParams) => ArrayBuffer | undefined): CapturedModelExportPart[] {
  const params = config.appMode === 'jig' ? buildScadParams(config, [], []) : buildScadParams(config);
  const perFace = new Map<JigPrintSide, ExportParams>();
  return plan.map(part => {
    let sideParams = params;
    if (!params.reversible_jig_tray && (part.jigSide === 'top' || part.jigSide === 'bottom')) {
      const side = part.jigSide;
      sideParams = perFace.get(side) ?? buildScadParams(jigConfigForSide(config, side), [], []);
      perFace.set(side, sideParams);
    }
    const snapshot: ExportParams = JSON.parse(JSON.stringify(previewPartParams(sideParams, part.name)));
    const bytes = cachedPart?.(part.name, snapshot);
    return { ...part, params: snapshot, ...(bytes ? { bytes } : {}) };
  });
}

interface Transaction { token: string; directory: string }
export type ExportPhase = 'begin' | 'write' | 'commit';

export type ModelExportProgress =
  | { phase: 'write'; part: ModelExportPart['name']; side?: ModelExportPart['jigSide']; current: number; total: number }
  | { phase: 'commit' };

export class ModelExportError extends Error {
  readonly name = 'ModelExportError';
  constructor(
    readonly originalError: unknown,
    readonly phase: ExportPhase,
    readonly failedPart: ModelExportPart['name'] | undefined,
    readonly completed: number,
    readonly total: number,
    readonly cancelled: boolean,
    readonly cleanupError?: unknown,
    readonly failedSide?: ModelExportPart['jigSide'],
  ) {
    super(originalError instanceof Error ? originalError.message : String(originalError));
  }
}

/** A failed or cancelled export never returns a final directory. Parameters
 * and cached bytes must describe the same snapshot, selected by the caller. */
export async function exportModels(options: {
  invoke: Invoke;
  parentDir: string;
  name: string;
  params?: Record<string, unknown>;
  parts: readonly ModelExportPart[];
  signal?: AbortSignal;
  active?: () => boolean;
  onProgress?: (progress: ModelExportProgress) => void;
}): Promise<string> {
  let transaction: Transaction | undefined;
  let phase: ExportPhase = 'begin';
  let failedPart: ModelExportPart['name'] | undefined;
  let failedSide: ModelExportPart['jigSide'];
  let completed = 0;
  let cancelled = false;
  const checkActive = () => {
    if (options.signal?.aborted || options.active?.() === false) {
      cancelled = true;
      throw new Error('Model export cancelled');
    }
  };
  try {
    checkActive();
    if (!options.parts.length) throw new Error('No model parts to export');
    transaction = await options.invoke<Transaction>('begin_model_export', {
      parentDir: options.parentDir, name: options.name,
      filenames: options.parts.map(part => part.filename),
    });
    checkActive();
    phase = 'write';
    for (const part of options.parts) {
      failedPart = part.name;
      failedSide = part.jigSide;
      checkActive();
      options.onProgress?.({ phase: 'write', part: part.name, ...(part.jigSide ? { side: part.jigSide } : {}), current: completed + 1, total: options.parts.length });
      const { token } = transaction;
      if (part.bytes) {
        // A raw body stays binary; inside an argument object it becomes a JSON number array.
        await options.invoke('write_file_bytes', part.bytes, {
          headers: { 'x-export-token': token, 'x-export-filename': part.filename },
        });
      } else {
        const params = part.params ?? options.params;
        if (!params) throw new Error('No model parameters to export');
        await options.invoke('export_stl', { params, part: part.rust, token, filename: part.filename });
      }
      completed += 1;
      checkActive();
    }
    phase = 'commit';
    failedPart = undefined;
    failedSide = undefined;
    checkActive();
    options.onProgress?.({ phase: 'commit' });
    const directory = await options.invoke<string>('commit_model_export', { token: transaction.token });
    // A completed commit owns a valid final export, even if the component was
    // disposed while the final IPC was pending. Do not roll back that export.
    transaction = undefined;
    return directory;
  } catch (originalError) {
    let cleanupError: unknown;
    if (transaction) {
      try { await options.invoke('abort_model_export', { token: transaction.token }); }
      catch (error) { cleanupError = error; }
    }
    throw new ModelExportError(originalError, phase, failedPart, completed, options.parts.length, cancelled, cleanupError, failedSide);
  }
}
