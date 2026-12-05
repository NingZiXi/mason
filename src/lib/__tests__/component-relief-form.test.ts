import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { createRenderer, defineComponent, h, nextTick, type Component } from 'vue';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { ElSwitch, ID_INJECTION_KEY } from 'element-plus';
import { readFileSync } from 'node:fs';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import * as config from '../../stores/config';
import * as relief from '../component-relief';
import * as helpers from '../component-relief-editor';
import * as automatic from '../component-relief-auto';
import * as padGuide from '../relief-pad-guide';
import * as shortcuts from '../history-shortcuts';
import * as params from '../model-params';
import * as placement from '../stencil-placement';

// Compile both actual templates and mount the actual Element Plus switch. This
// covers the parent binding and component event contract omitted by an editor
// test that supplies its props manually or substitutes a simplified switch.
const passSlots = defineComponent({ setup: (_props, { slots }) => () => h('div', slots.default?.()) });
const empty = defineComponent({ setup: () => () => null });
const preview = defineComponent({ emits: ['edit'], setup: (_props, { emit }) => () => h('button', {
  'data-open-editor': true, onClick: () => emit('edit'),
}) });
let Editor: Component;
const invoke = vi.fn().mockResolvedValue({ valid: true });
function loadComponent(name: 'ComponentReliefEditor' | 'ComponentReliefForm', editor = Editor): Component {
  const source = readFileSync(new URL(`../../components/${name}.vue`, import.meta.url), 'utf8');
  const descriptor = parse(source).descriptor;
  const script = compileScript(descriptor, { id: `integration-${name}` });
  const javascript = transpileModule(script.content, { compilerOptions: { module: ModuleKind.CommonJS,
    target: ScriptTarget.ES2022 } }).outputText;
  const compiled = { exports: {} as { default: Component } };
  const resolveImport = (dependency: string): unknown => {
    if (dependency === 'vue') return Vue;
    if (dependency === 'element-plus') return { ElSwitch };
    if (dependency === 'vue-i18n') return { useI18n: () => ({ t: (key: string) => key }) };
    if (dependency === '@tauri-apps/api/core') return { invoke };
    if (dependency.endsWith('/stores/config')) return config;
    if (dependency.endsWith('/component-relief')) return relief;
    if (dependency.endsWith('/component-relief-editor')) return helpers;
    if (dependency.endsWith('/component-relief-auto')) return automatic;
    if (dependency.endsWith('/relief-pad-guide')) return padGuide;
    if (dependency.endsWith('/history-shortcuts')) return shortcuts;
    if (dependency.endsWith('/directives/app-tooltip')) return { vAppTooltip: {} };
    if (dependency.endsWith('/model-params')) return params;
    if (dependency.endsWith('/stencil-placement')) return placement;
    if (dependency.endsWith('/ComponentReliefEditor.vue')) return { __esModule: true, default: editor };
    if (dependency.endsWith('/ComponentReliefPreview.vue')) return { default: preview };
    if (dependency.endsWith('/SlidingIndicator.vue')) return { default: empty };
    if (dependency.endsWith('/MotionCollapse.vue') || dependency.endsWith('/InlineHelp.vue')) return { default: passSlots };
    throw new Error(`Unexpected dependency: ${dependency}`);
  };
  new Function('require', 'exports', 'module', javascript)(resolveImport, compiled.exports, compiled);
  const template = compileTemplate({ source: descriptor.template!.content, filename: name + '.vue', id: name, compilerOptions: { bindingMetadata: script.bindings } });
  const templateCode = transpileModule(template.code, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }).outputText;
  const renderModule = { exports: {} as { render: (args: unknown) => unknown } };
  new Function('require', 'exports', 'module', templateCode)(resolveImport, renderModule.exports, renderModule);
  Object.assign(compiled.exports.default, { render: renderModule.exports.render });
  return compiled.exports.default;
}
Editor = loadComponent('ComponentReliefEditor');
const Form = loadComponent('ComponentReliefForm');

interface Node { tag: string; props: Record<string, unknown>; children: Node[]; parent: Node | null; text: string }
const node = (tag: string, text = ''): Node => Vue.markRaw({ tag, props: {}, children: [], parent: null, text });
const renderer = createRenderer<Node, Node>({
  createElement: tag => Object.assign(node(tag), { clientWidth: 600, clientHeight: 400, focus: () => {} }),
  createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (element, text) => { element.text = text; },
  setElementText: (element, text) => { element.text = text; element.children = []; },
  patchProp: (element, key, _previous, value) => { element.props[key] = value; },
  insert: (element, parent, anchor) => {
    if (element.parent) element.parent.children.splice(element.parent.children.indexOf(element), 1);
    element.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index < 0) parent.children.push(element); else parent.children.splice(index, 0, element);
  },
  remove: element => { if (element.parent) element.parent.children.splice(element.parent.children.indexOf(element), 1); },
  parentNode: element => element.parent,
  nextSibling: element => element.parent?.children[element.parent.children.indexOf(element) + 1] ?? null,
  insertStaticContent: (content, parent, anchor) => {
    const element = node('#static', content); element.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index < 0) parent.children.push(element); else parent.children.splice(index, 0, element);
    return [element, element];
  },
});
const all = (root: Node): Node[] => [root, ...root.children.flatMap(all)];
const click = (element: Node) => (element.props.onClick as (event: unknown) => void)({ preventDefault: () => {} });
let pinia: ReturnType<typeof createPinia>;
const mounted: Array<() => void> = [];
beforeEach(() => {
  invoke.mockClear();
  pinia = createPinia(); setActivePinia(pinia);
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => { mounted.splice(0).forEach(unmount => unmount()); disposePinia(pinia); vi.unstubAllGlobals(); });
async function settle() { for (let index = 0; index < 8; ++index) { await Promise.resolve(); await nextTick(); } }
const boardOutline = (): Array<[number, number]> => [[-20, -15], [20, -15], [20, 15], [-20, 15]];
async function mountForm(width = config.DEFAULT.ejectSlotWidth, component = Form, withBoard = true) {
  const store = config.useConfigStore();
  if (withBoard) Object.assign(store.config, { appMode: 'jig', componentReliefEnabled: true, ejectSlotWidth: width,
    ejectHoleDiameter: 12.5, pcbOutlinePoints: boardOutline() });
  await nextTick(); store.clearParameterHistory();
  const root = node('root');
  const app = renderer.createApp(component); app.use(pinia); app.provide(ID_INJECTION_KEY, { prefix: 1, current: 0 });
  app.component('ElDialog', passSlots);
  app.component('ElInputNumber', defineComponent({ setup: () => () => null }));
  app.mount(root); mounted.push(() => app.unmount());
  await settle();
  if (withBoard) {
    click(all(root).find(element => element.props['data-open-editor'])!);
    await settle();
  }
  const input = () => all(root).find(element => element.props.role === 'switch'
    && element.props['aria-label'] === 'config.ejectSlot')!;
  const toggle = async () => { expect(input()).toBeDefined(); click(input().parent!); await settle(); };
  return { store, root, input, toggle };
}

describe('relief entry before importing a board', () => {
  it('keeps the disabled entry visible, then unlocks it when the board arrives', async () => {
    const { store, root } = await mountForm(undefined, Form, false);
    const entry = () => all(root).find(element => element.props.role === 'switch' && element.props['aria-label'] === 'relief.title');
    expect(entry()).toBeDefined();
    expect(entry()?.props.disabled).toBe(true);
    expect(all(root).some(element => element.text === 'relief.importFirst')).toBe(true);
    expect(all(root).some(element => element.props['data-open-editor'])).toBe(false);

    const board = { width: 40, height: 30, center: { x: 0, y: 0 }, outlinePoints: boardOutline(), outlineHoles: [] };
    store.applyGerberImport({ filename: 'board.gko', isPanel: false, mode: 'panel', hasPads: false,
      variants: { panel: board, single: board } });
    await settle();
    expect(entry()?.props.disabled).toBe(false);
    expect(entry()?.props['aria-checked']).toBe(false);
    click(entry()!); await settle();
    expect(entry()?.props['aria-checked']).toBe(true);
    expect(all(root).some(element => element.props['data-open-editor'])).toBe(true);

    store.config.appMode = 'stencil'; await settle();
    expect(entry()).toBeUndefined();
  });
});

describe('relief form and editor eject-hole integration', () => {
  it.each([config.DEFAULT.ejectSlotWidth, 0])('shows the actual saved switch state for width %s', async width => {
    const { store, input, toggle } = await mountForm(width);
    expect(input().props['aria-checked']).toBe(width > 0);
    await toggle();
    expect(store.config.ejectSlotWidth > 0).toBe(!(width > 0));
    expect(input().props['aria-checked']).toBe(!(width > 0));
    expect(store.config.ejectHoleDiameter).toBe(12.5);
    await toggle();
    expect(store.config.ejectSlotWidth > 0).toBe(width > 0);
    expect(input().props['aria-checked']).toBe(width > 0);
    expect(store.config.ejectHoleDiameter).toBe(12.5);
  });
  it('reflects main-settings changes and undo/redo without resetting the diameter', async () => {
    const { store, input, toggle } = await mountForm();
    await toggle();
    await store.undo(); await settle();
    expect(input().props['aria-checked']).toBe(true);
    await store.redo(); await settle();
    expect(input().props['aria-checked']).toBe(false);
    store.config.ejectSlotWidth = config.DEFAULT.ejectSlotWidth; await settle();
    expect(input().props['aria-checked']).toBe(true);
    expect(store.config.ejectHoleDiameter).toBe(12.5);
  });
});

describe('relief editing on the shared dual-pocket tray', () => {
  it('validates both slots and passes the bottom plan as the active merge input', async () => {
    const front = { id: 'front', shape: 'rect', x: 0, y: 0, width: 5, height: 4, depth: 3 } as const;
    const back = { ...front, id: 'back', depth: 10 };
    const editor = defineComponent({ props: ['validateRegions', 'mergeRegions'], setup: props => () => h('button', {
      'data-test-relief-edit': true,
      onClick: async () => {
        await props.validateRegions([back]);
        await props.mergeRegions([back], 1, ['back']);
      },
    }) });
    const { store, root } = await mountForm(config.DEFAULT.ejectSlotWidth, loadComponent('ComponentReliefForm', editor));
    Object.assign(store.config, { pcbSizeX: 40, pcbSizeY: 30, stencilSizeX: 100, stencilSizeY: 100,
      componentReliefRegions: { top: [front], bottom: [] }, jigPrintSide: 'bottom' });
    store.setSharedStencilSheet(true);
    store.setStencilPlacements({ top: { x: 0, y: 21, quarter: 0 }, bottom: null });
    await settle();
    const edit = () => click(all(root).find(el => el.props['data-test-relief-edit'])!);
    edit(); await settle();
    expect(invoke).toHaveBeenNthCalledWith(1, 'validate_component_relief', { params: expect.objectContaining({
      shared_stencil_tray: false, jig_print_side: 'bottom', component_relief_regions: [back],
    }) });

    store.setStencilPlacement('bottom', { x: 0, y: -22, quarter: 2 });
    await settle(); invoke.mockClear();
    edit(); await settle();
    expect(invoke).toHaveBeenNthCalledWith(1, 'validate_component_relief', { params: expect.objectContaining({
      shared_stencil_tray: true, jig_print_side: 'top', component_relief_regions: [front], component_relief_regions_peer: [back],
    }) });
    expect(invoke).toHaveBeenNthCalledWith(2, 'merge_component_relief', { gap: 1, selectedIds: ['back'],
      params: expect.objectContaining({ shared_stencil_tray: true, jig_print_side: 'bottom',
        pcb_placement: { x: 0, y: -22, quarter: 2 }, pcb_placement_peer: { x: 0, y: 21, quarter: 0 },
        component_relief_regions: [back], component_relief_regions_peer: [front],
      }),
    });
  });
});
