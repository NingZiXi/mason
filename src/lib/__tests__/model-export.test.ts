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

  it.each(['stl', 'step'] as const)('lists one two-pocket tray and a frame pair (%s)', fmt => {
    expect(modelExportPlan('jig', fmt, true, true).map(p => p.filename)).toEqual([
      `jig_base.${fmt}`, `jig_pcb_insert.${fmt}`, `jig_top_cover.${fmt}`,
    ]);
    expect(modelExportPlan('stencil', fmt, true, true).map(p => p.filename)).toEqual([
      `stencil_top.${fmt}`, `stencil_bottom.${fmt}`,
    ]);
  });
  it('plans one DXF aperture file for each imported stencil face', () => {
    expect(modelExportPlan('stencil', 'dxf', true, true).map(part => part.filename)).toEqual([
      'stencil_top.dxf', 'stencil_bottom.dxf',
    ]);
    expect(modelExportPlan('stencil', 'dxf', true, false).map(part => part.filename)).toEqual(['stencil_top.dxf']);
    expect(modelExportPlan('stencil', 'dxf', false, true).map(part => part.filename)).toEqual(['stencil_bottom.dxf']);
    expect(() => modelExportPlan('jig', 'dxf', true, true)).toThrow('DXF export is only available for PCB stencils');
  });

  it('writes generated DXF bytes through the existing atomic export transaction', async () => {
    const { invoke, options } = setup();
    const bytes = new TextEncoder().encode('DXF aperture paths').buffer;
    const dxfParts = modelExportPlan('stencil', 'dxf', true, true).map(part => ({ ...part, bytes }));
    await expect(exportModels({ ...options, parts: dxfParts })).resolves.toBe('C:\\export\\board');
    expect(invoke).toHaveBeenCalledWith('begin_model_export', {
      parentDir: 'C:\\export', name: 'board', filenames: ['stencil_top.dxf', 'stencil_bottom.dxf'],
    });
    expect(invoke.mock.calls.filter(([command]) => command === 'write_file_bytes')).toEqual([
      ['write_file_bytes', bytes, { headers: { 'x-export-token': 'ours', 'x-export-filename': 'stencil_top.dxf' } }],
      ['write_file_bytes', bytes, { headers: { 'x-export-token': 'ours', 'x-export-filename': 'stencil_bottom.dxf' } }],
    ]);
    expect(invoke).toHaveBeenCalledWith('commit_model_export', { token: 'ours' });
  });

  it.each([
    [true, false, ['stencil_top.stl']], [false, true, ['stencil_bottom.stl']],
    [true, true, ['stencil_top.stl', 'stencil_bottom.stl']], [false, false, ['stencil_top.stl']],
  ] as const)('uses the available stencil faces (top=%s, bottom=%s)', (top, bottom, files) => {
    expect(modelExportPlan('stencil', 'stl', top, bottom).map(p => p.filename)).toEqual(files);
  });
});

function setup(behavior?: (command: string, args?: Record<string, unknown>) => unknown) {
  // Raw bodies carry bytes only; every other command has named arguments.
  const invoke = vi.fn(async (command: string, body?: Record<string, unknown> | ArrayBuffer, _options?: unknown) => {
    const args = body instanceof ArrayBuffer ? undefined : body;
    const result = behavior?.(command, args);
    if (result !== undefined) return await result;
    if (command === 'begin_model_export') return { token: 'ours', directory: 'C:\\export\\.mason-export-ours.tmp' };
    if (command === 'commit_model_export') return 'C:\\export\\board';
  });
  const options = { invoke: invoke as Parameters<typeof exportModels>[0]['invoke'],
    parentDir: 'C:\\export', name: 'board', params: { pcb_size_x: 20 }, parts };
  return { invoke, options };
}

describe('model export transactions', () => {
  it('writes a single tray with both pockets and both relief plans regardless of the selected printing face', async () => {
    const { invoke, options } = setup();
    const plan = modelExportPlan('jig', 'stl', true, true);
    const config = {
      ...DEFAULT, stencilPlacementEnabled: true, stencilSharedSheet: true, componentReliefEnabled: true,
      jigPrintSide: 'bottom' as const,
      stencilPlacements: { top: { x: 6, y: 19, quarter: 0 as const, stencilFlipped: true }, bottom: { x: -4, y: -21, quarter: 2 as const, stencilFlipped: true } },
      componentReliefRegions: { top: [], bottom: [{
        id: 'underside-opamp', shape: 'rect' as const, depth: 12, x: 3, y: 2, width: 4, height: 2,
      }] },
    };
    const writes = captureModelExportParts(config, plan);
    config.stencilPlacements.bottom.x = 17;
    config.componentReliefRegions.bottom[0].depth = 2;
    await expect(exportModels({ invoke: options.invoke, parentDir: options.parentDir, name: options.name, parts: writes })).resolves.toBe('C:\\export\\board');
    const requests = invoke.mock.calls.filter(([command]) => command === 'export_stl').map(([, args]) => args);
    const shared = {
      shared_stencil_tray: true, jig_print_side: 'top',
      pcb_placement: { x: 6, y: 19, quarter: 0, stencil_flipped: true },
      pcb_placement_peer: { x: -4, y: -21, quarter: 2, stencil_flipped: true },
      component_relief_regions: [],
      component_relief_regions_peer: [{ id: 'underside-opamp', depth: 12 }],
      insert_height: expect.closeTo(14.8),
    };
    expect(requests).toMatchObject([
      { part: 'base', params: shared, filename: 'jig_base.stl' },
      { part: 'pcb_insert', params: shared, filename: 'jig_pcb_insert.stl' },
      { part: 'top_cover', params: shared, filename: 'jig_top_cover.stl' },
    ]);
    expect(invoke).toHaveBeenLastCalledWith('commit_model_export', { token: 'ours' });
  });

  it('rolls back staged files if the shared tray cannot be exported', async () => {
    const { invoke, options } = setup((command, args) => {
      if (command === 'export_stl' && args?.filename === 'jig_pcb_insert.step') {
        throw new Error('a slot conflicts with the shared tray');
      }
    });
    const plan = modelExportPlan('jig', 'step', true, true);
    await expect(exportModels({ ...options, parts: plan })).rejects.toMatchObject({
      completed: 1, total: 3, failedPart: 'insert', phase: 'write',
    });
    expect(invoke.mock.calls.map(call => call[0])).toEqual([
      'begin_model_export', 'export_stl', 'export_stl', 'abort_model_export',
    ]);
    expect(invoke).toHaveBeenLastCalledWith('abort_model_export', { token: 'ours' });
  });

  it('writes cached and generated parts only inside staging and commits once every part succeeds', async () => {
    const { invoke, options } = setup();
    expect(await exportModels(options)).toBe('C:\\export\\board');
    expect(invoke.mock.calls.map(call => call[0])).toEqual([
      'begin_model_export', 'write_file_bytes', 'export_stl', 'export_stl', 'commit_model_export',
    ]);
    expect(invoke.mock.calls[1]).toEqual(['write_file_bytes', parts[0].bytes,
      { headers: { 'x-export-token': 'ours', 'x-export-filename': 'jig_base.stl' } }]);
    expect(invoke.mock.calls[2][1]).toMatchObject({ token: 'ours', filename: 'jig_pcb_insert.stl' });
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

describe('ordinary jig printing scope', () => {
  it('exports both orientations as six independently named parts', () => {
    const cfg = { ...DEFAULT, jigTrayMode: 'separate' as const, jigPrintSide: 'bottom' as const };
    const parts = captureModelExportParts(cfg, modelExportPlan('jig', 'stl', true, true, cfg));
    expect(parts.map(part => part.filename)).toEqual([
      'jig_top_base.stl', 'jig_top_pcb_insert.stl', 'jig_top_top_cover.stl',
      'jig_bottom_base.stl', 'jig_bottom_pcb_insert.stl', 'jig_bottom_top_cover.stl',
    ]);
    expect(parts.map(part => part.params.jig_print_side)).toEqual(['top', 'top', 'top', 'bottom', 'bottom', 'bottom']);
  });

  it('keeps the existing single-file names when exporting only the bottom fixture', () => {
    const cfg = { ...DEFAULT, jigPrintSide: 'bottom' as const };
    const parts = captureModelExportParts(cfg, modelExportPlan('jig', 'stl', false, true, cfg));
    expect(parts.map(part => part.filename)).toEqual(['jig_base.stl', 'jig_pcb_insert.stl', 'jig_top_cover.stl']);
    expect(parts.every(part => part.params.jig_print_side === 'bottom' && !part.params.component_relief_enabled)).toBe(true);
  });

  it('exports one universal tray and both pairs of frames', () => {
    const cfg = { ...DEFAULT, jigTrayMode: 'reversible' as const, jigPrintSide: 'bottom' as const };
    const parts = captureModelExportParts(cfg, modelExportPlan('jig', 'step', true, true, cfg));
    expect(parts.map(part => part.filename)).toEqual([
      'jig_top_base.step', 'jig_top_top_cover.step', 'jig_bottom_base.step', 'jig_bottom_top_cover.step', 'jig_shared_pcb_insert.step',
    ]);
    expect(parts.filter(part => part.rust === 'pcb_insert')).toHaveLength(1);
    expect(parts.every(part => part.params.reversible_jig_tray)).toBe(true);
  });
});
