import { DEFAULT } from '../../stores/config';
import { describe, expect, it, vi } from 'vitest';
import { modelExportPlan, exportModels, captureModelExportParts, ModelExportError, type ModelExportPart } from '../model-export';

const parts: ModelExportPart[] = [
  { name: 'base', rust: 'base', filename: 'jig_base.stl', bytes: new ArrayBuffer(12) },
  { name: 'insert', rust: 'pcb_insert', filename: 'jig_pcb_insert.stl' },
  { name: 'cover', rust: 'top_cover', filename: 'jig_top_cover.stl' },
];

describe('export file scope', () => {
  it('always exports the complete jig, even when stencil data exists on only one side', () => {
    expect(modelExportPlan('jig', 'step', false, true).map(p => p.filename)).toEqual([
      'jig_base.step', 'jig_pcb_insert.step', 'jig_top_cover.step',
    ]);
  });

  it.each(['stl', 'step'] as const)('lists only one pair of frames and a separately named tray for each face (%s)', fmt => {
    expect(modelExportPlan('jig', fmt, true, true, true).map(p => p.filename)).toEqual([
      `jig_base.${fmt}`, `jig_top_cover.${fmt}`, `jig_pcb_insert_top.${fmt}`, `jig_pcb_insert_bottom.${fmt}`,
    ]);
    expect(modelExportPlan('stencil', fmt, true, true, true).map(p => p.filename)).toEqual([
      `stencil_top.${fmt}`, `stencil_bottom.${fmt}`,
    ]);
  });
  it.each([
    [true, false, ['stencil_top.stl']], [false, true, ['stencil_bottom.stl']],
    [true, true, ['stencil_top.stl', 'stencil_bottom.stl']], [false, false, ['stencil_top.stl']],
  ] as const)('uses the available stencil faces (top=%s, bottom=%s)', (top, bottom, files) => {
    expect(modelExportPlan('stencil', 'stl', top, bottom).map(p => p.filename)).toEqual(files);
  });
});

function setup(behavior?: (command: string, args?: Record<string, unknown>) => unknown) {
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const result = behavior?.(command, args);
    if (result !== undefined) return await result;
    if (command === 'begin_model_export') return { token: 'ours', directory: 'C:\\export\\.mason-export-ours.tmp' };
    if (command === 'commit_model_export') return 'C:\\export\\board';
  });
  const options = { invoke: invoke as <T>(command: string, args?: Record<string, unknown>) => Promise<T>,
    parentDir: 'C:\\export', name: 'board', params: { pcb_size_x: 20 }, parts };
  return { invoke, options };
}

describe('model export transactions', () => {
  it('writes top and bottom with separately captured geometry and only one shared frame pair', async () => {
    const { invoke, options } = setup();
    const plan = modelExportPlan('jig', 'stl', true, true, true);
    const config = {
      ...DEFAULT, stencilPlacementEnabled: true, stencilSharedSheet: true, componentReliefEnabled: true,
      jigPrintSide: 'bottom' as const,
      stencilPlacements: { top: { x: 6, y: 19, quarter: 0 as const }, bottom: { x: -4, y: -21, quarter: 2 as const } },
      componentReliefRegions: { top: [], bottom: [{
        id: 'underside-opamp', shape: 'rect' as const, depth: 12, x: 3, y: 2, width: 4, height: 2,
      }] },
    };
    const writes = captureModelExportParts(config, plan);
    config.stencilPlacements.bottom.x = 17;
    config.componentReliefRegions.bottom[0].depth = 2;
    await expect(exportModels({ invoke: options.invoke, parentDir: options.parentDir, name: options.name, parts: writes })).resolves.toBe('C:\\export\\board');
    const requests = invoke.mock.calls.filter(([command]) => command === 'export_stl').map(([, args]) => ({
      part: args?.part, params: args?.params, filename: String(args?.outputPath).split('\\').pop(),
    }));
    const top = { jig_print_side: 'top', pcb_placement: { x: 6, y: 19, quarter: 0 },
      pcb_placement_peer: { x: -4, y: -21, quarter: 2 }, component_relief_regions: [], insert_height: 8 };
    const bottom = { jig_print_side: 'bottom', pcb_placement: { x: -4, y: -21, quarter: 2 },
      pcb_placement_peer: { x: 6, y: 19, quarter: 0 }, component_relief_regions: [{ id: 'underside-opamp', depth: 12 }] };
    expect(requests).toMatchObject([
      { part: 'base', params: top, filename: 'jig_base.stl' },
      { part: 'top_cover', params: top, filename: 'jig_top_cover.stl' },
      { part: 'pcb_insert', params: top, filename: 'jig_pcb_insert_top.stl' },
      { part: 'pcb_insert', params: bottom, filename: 'jig_pcb_insert_bottom.stl' },
    ]);
    expect(requests[3].params).toHaveProperty('insert_height', expect.closeTo(14.8));
    expect(invoke).toHaveBeenLastCalledWith('commit_model_export', { token: 'ours' });
  });

  it('rolls back the frame and other tray if the final tray cannot be exported', async () => {
    const { invoke, options } = setup((command, args) => {
      if (command === 'export_stl' && String(args?.outputPath).endsWith('jig_pcb_insert_bottom.step')) {
        throw new Error('bottom tray is unsupported');
      }
    });
    const plan = modelExportPlan('jig', 'step', true, true, true);
    await expect(exportModels({ ...options, parts: plan })).rejects.toMatchObject({
      completed: 3, total: 4, failedPart: 'insert_bottom', phase: 'write',
    });
    expect(invoke.mock.calls.map(call => call[0])).toEqual([
      'begin_model_export', 'export_stl', 'export_stl', 'export_stl', 'export_stl', 'abort_model_export',
    ]);
    expect(invoke).toHaveBeenLastCalledWith('abort_model_export', { token: 'ours' });
  });

  it('writes cached and generated parts only inside staging and commits once every part succeeds', async () => {
    const { invoke, options } = setup();
    expect(await exportModels(options)).toBe('C:\\export\\board');
    expect(invoke.mock.calls.map(call => call[0])).toEqual([
      'begin_model_export', 'write_file_bytes', 'export_stl', 'export_stl', 'commit_model_export',
    ]);
    expect(invoke.mock.calls[1][1]).toMatchObject({ path: 'C:\\export\\.mason-export-ours.tmp\\jig_base.stl', bytes: parts[0].bytes });
    expect(invoke.mock.calls[2][1]).toMatchObject({ outputPath: 'C:\\export\\.mason-export-ours.tmp\\jig_pcb_insert.stl' });
  });

  it('keeps the part number on its in-flight write and separates finalization from success', async () => {
    let releaseWrite!: () => void, releaseCommit!: () => void;
    const { options } = setup(cmd => {
      if (cmd === 'write_file_bytes') return new Promise<void>(resolve => { releaseWrite = resolve; });
      if (cmd === 'commit_model_export') return new Promise<string>(resolve => { releaseCommit = () => resolve('output'); });
    });
    const onProgress = vi.fn();
    const done = vi.fn();
    const result = exportModels({ ...options, onProgress }).then(done);
    await vi.waitFor(() => expect(releaseWrite).toBeTypeOf('function'));
    expect(onProgress.mock.calls).toEqual([[{ phase: 'write', part: 'base', current: 1, total: 3 }]]);
    releaseWrite();
    await vi.waitFor(() => expect(releaseCommit).toBeTypeOf('function'));
    expect(onProgress.mock.calls.slice(1)).toEqual([
      [{ phase: 'write', part: 'insert', current: 2, total: 3 }],
      [{ phase: 'write', part: 'cover', current: 3, total: 3 }],
      [{ phase: 'commit' }],
    ]);
    expect(done).not.toHaveBeenCalled();
    releaseCommit(); await result;
    expect(done).toHaveBeenCalledWith('output');
  });

  it('aborts a partially written export and reports the failed part and completed count', async () => {
    const { invoke, options } = setup((command) => {
      if (command === 'export_stl') throw new Error('geometry failed');
    });
    const error = await exportModels(options).catch(error => error);
    expect(error).toBeInstanceOf(ModelExportError);
    expect(error).toMatchObject({ message: 'geometry failed', failedPart: 'insert', completed: 1, total: 3, phase: 'write', cancelled: false });
    expect(invoke.mock.calls.map(call => call[0])).toEqual(['begin_model_export', 'write_file_bytes', 'export_stl', 'abort_model_export']);
    expect(invoke).toHaveBeenLastCalledWith('abort_model_export', { token: 'ours' });
  });

  it('preserves the original failure when cleanup itself fails', async () => {
    const { options } = setup((command) => {
      if (command === 'write_file_bytes') throw new Error('disk full');
      if (command === 'abort_model_export') throw new Error('file is locked');
    });
    const error = await exportModels(options).catch(error => error);
    expect(error).toMatchObject({ message: 'disk full', completed: 0, failedPart: 'base' });
    expect(error.cleanupError.message).toBe('file is locked');
  });

  it('aborts if final validation or publication fails', async () => {
    const { invoke, options } = setup((command) => {
      if (command === 'commit_model_export') throw new Error('empty model file');
    });
    const error = await exportModels(options).catch(error => error);
    expect(error).toMatchObject({ completed: 3, phase: 'commit', failedPart: undefined });
    expect(invoke).toHaveBeenLastCalledWith('abort_model_export', { token: 'ours' });
  });

  it('waits for an in-flight write before aborting, and never starts another part after cancellation', async () => {
    const controller = new AbortController();
    const { invoke, options } = setup((command) => {
      if (command === 'write_file_bytes') controller.abort();
    });
    const error = await exportModels({ ...options, signal: controller.signal }).catch(error => error);
    expect(error).toMatchObject({ completed: 1, cancelled: true });
    expect(invoke.mock.calls.map(call => call[0])).toEqual(['begin_model_export', 'write_file_bytes', 'abort_model_export']);
  });

  it('does not create any directory when already cancelled and does not abort an unrelated export on begin failure', async () => {
    const controller = new AbortController(); controller.abort();
    const { invoke, options } = setup();
    await expect(exportModels({ ...options, signal: controller.signal })).rejects.toMatchObject({ cancelled: true });
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockImplementation(async () => { throw new Error('access denied'); });
    await expect(exportModels(options)).rejects.toMatchObject({ message: 'access denied', phase: 'begin' });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('keeps a successful published export when the view is disposed while commit is pending', async () => {
    let active = true;
    const { invoke, options } = setup(command => {
      if (command === 'commit_model_export') active = false;
    });
    expect(await exportModels({ ...options, active: () => active })).toBe('C:\\export\\board');
    expect(invoke.mock.calls.some(call => call[0] === 'abort_model_export')).toBe(false);
  });
});
