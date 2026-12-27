import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Vue from 'vue';
import { createRenderer, defineComponent, h, markRaw, nextTick, ref, type Component } from 'vue';
import { vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import * as config from '../../stores/config';
import * as focusParameter from '../focus-parameter-control';
import * as ejectHole from '../eject-hole';
import * as componentRelief from '../component-relief';
import * as padOverrides from '../pad-overrides';
import * as uiStore from '../../stores/ui';
import { useWorkSessionStore } from '../../stores/work-session';
import { useConfigStore, type AppMode } from '../../stores/config';
import { useUiStore } from '../../stores/ui';

// Compile actual browser templates rather than Vitest's SSR-only SFC output.
const empty = defineComponent({ render: () => null });
const passSlots = defineComponent({ setup: (_props, { slots }) => () => h('section', [slots.default?.(), slots.trailing?.(), slots.control?.()]) });
function loadForm(name: 'ConfigForm' | 'StencilForm'): Component {
  const source = readFileSync(new URL(`../../components/${name}.vue`, import.meta.url), 'utf8');
  const script = compileScript(parse(source).descriptor, { id: name, inlineTemplate: true });
  const javascript = transpileModule(script.content, { compilerOptions: {
    module: ModuleKind.CommonJS, target: ScriptTarget.ES2022,
  } }).outputText;
  const compiled = { exports: {} as { default: Component } };
  const resolveImport = (dependency: string): unknown => {
    if (dependency === 'vue') return Vue;
    if (dependency === 'element-plus') return { ElSwitch: empty };
    if (dependency === 'vue-i18n') return { useI18n: () => ({ locale: ref('en-US'), t: (key: string) => key }) };
    if (dependency.endsWith('/stores/config')) return config;
    if (dependency.endsWith('/stores/ui')) return uiStore;
    if (dependency.endsWith('/lib/focus-parameter-control')) return focusParameter;
    if (dependency.endsWith('/lib/eject-hole')) return ejectHole;
    if (dependency.endsWith('/lib/component-relief')) return componentRelief;
    if (dependency.endsWith('/lib/pad-overrides')) return padOverrides;
    if (dependency.endsWith('/directives/app-tooltip')) return { vAppTooltip: {} };
    if (dependency.endsWith('.vue')) return { __esModule: true, default:
      /\/(MotionCollapse|InlineHelp)\.vue$/.test(dependency) ? passSlots : empty };
    throw new Error(`Unexpected dependency: ${dependency}`);
  };
  new Function('require', 'exports', 'module', javascript)(resolveImport, compiled.exports, compiled);
  return compiled.exports.default;
}
const ConfigForm = loadForm('ConfigForm'), StencilForm = loadForm('StencilForm');

interface Node { tag: string; props: Record<string, unknown>; children: Node[]; parent: Node | null; text: string }
const node = (tag: string, text = ''): Node => markRaw({ tag, props: {}, children: [], parent: null, text });
const renderer = createRenderer<Node, Node>({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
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
const text = (root: Node): string => root.text + root.children.map(text).join('');
const click = (element: Node) => (element.props.onClick as () => void)();
let pinia: ReturnType<typeof createPinia>;
const mounted: Array<() => void> = [];
beforeEach(() => {
  pinia = createPinia(); setActivePinia(pinia);
  vi.stubGlobal('document', { documentElement: { setAttribute() {}, classList: { toggle() {} } } });
});
afterEach(() => { mounted.splice(0).forEach(unmount => unmount()); disposePinia(pinia); vi.unstubAllGlobals(); });

function mountForms(initialMode: AppMode) {
  const mode = ref(initialMode);
  const advancedOpen = ref({ jig: false, stencil: false });
  const input = defineComponent({ props: ['modelValue'], emits: ['focus', 'blur', 'update:modelValue'],
    setup(_props, { emit }) {
      return () => h('input', { onFocus: () => emit('focus'), onBlur: () => emit('blur'),
        onInput: (value: number | null) => emit('update:modelValue', value) });
    },
  });
  const slider = defineComponent({ props: ['modelValue'], emits: ['update:modelValue'],
    setup(props, { emit }) {
      return () => h('input', { type: 'range', value: props.modelValue,
        onInput: (value: number) => emit('update:modelValue', value) });
    },
  });
  const parent = defineComponent({ setup: () => () => h(mode.value === 'jig' ? ConfigForm : StencilForm, {
    advancedOpen: advancedOpen.value[mode.value],
    'onUpdate:advancedOpen': (value: boolean) => { advancedOpen.value[mode.value] = value; },
  }) });
  const root = node('root');
  const app = renderer.createApp(parent);
  app.use(pinia);
  app.component('ElInputNumber', input);
  app.component('ElSlider', slider);
  for (const name of ['ElCheckbox', 'ElSelect', 'ElOption']) app.component(name, empty);
  app.mount(root);
  mounted.push(() => app.unmount());
  const button = (label: string) => all(root).find(element => element.tag === 'button' && text(element).includes(label))!;
  const numberInput = (id: string) => all(root).find(element => element.tag === 'input' && element.props.id === id)!;
  const pressedThickness = () => all(root).find(element => element.props.class === 'preset-row')!.children
    .filter(element => element.props['aria-pressed'] === true).map(text);
  const advancedButton = () => all(root).find(element => element.tag === 'button' && element.props.class === 'advanced-toggle')!;
  return { mode, advancedOpen, root, button, numberInput, pressedThickness, advancedButton };
}

describe('parameter form editing', () => {
  it('switches the PCB stencil workflow without changing stencil geometry settings', async () => {
    const store = useConfigStore();
    const ui = useUiStore();
    const session = useWorkSessionStore();
    await session.initialize();
    const form = mountForms('stencil');
    const before = { thickness: store.config.stencilThickness, shrink: store.config.padShrink };

    expect(form.button('stencil.fdm3d').props['aria-pressed']).toBe(true);
    expect(form.button('stencil.laserCut').props['aria-pressed']).toBe(false);
    expect(form.numberInput('stencil-pcb-thickness')).toBeTruthy();
    expect(form.numberInput('stencil-thickness')).toBeTruthy();
    click(form.button('stencil.laserCut'));
    await nextTick();

    expect(ui.stencilFabricationMode).toBe('laser');
    expect(store.config.stencilThickness).toBe(before.thickness);
    expect(store.config.padShrink).toBe(before.shrink);
    expect(session.hasUnexportedChanges).toBe(false);
    expect(form.button('stencil.laserCut').props['aria-pressed']).toBe(true);
    expect(all(form.root).some(element => element.props.id === 'stencil-pcb-thickness')).toBe(false);
    expect(all(form.root).some(element => element.props.id === 'stencil-thickness')).toBe(false);
    expect(all(form.root).some(element => element.props.id === 'laser-material-thickness')).toBe(true);
    expect(text(form.root)).toContain('stencil.laserDxfContents');
    click(form.advancedButton());
    await nextTick();
    expect(text(form.root)).toContain('stencil.postProcess');
    expect(all(form.root).some(element => element.props.id === 'stencil-frame-width')).toBe(false);
    expect(all(form.root).some(element => element.props.id === 'stencil-corner-radius')).toBe(false);
    expect(all(form.root).some(element => element.props.id === 'stencil-pocket-clearance')).toBe(false);
    click(form.button('stencil.fdm3d'));
    await nextTick();
    expect(form.numberInput('stencil-thickness')).toBeTruthy();
    expect(form.numberInput('stencil-frame-width')).toBeTruthy();
    expect(form.numberInput('stencil-corner-radius')).toBeTruthy();
    expect(form.numberInput('stencil-pocket-clearance')).toBeTruthy();
    expect(text(form.root)).not.toContain('stencil.laserDxfContents');
  });
  it('offers a frameless sheet with its own size and restores the frame choice', async () => {
    const store = useConfigStore();
    const form = mountForms('stencil');
    store.config.appMode = 'stencil';
    store.config.stencilFrameShape = 'rect';
    click(form.button('stencil.frameSheet'));
    await nextTick();
    expect(store.config.stencilFlatSheet).toBe(true);
    expect(form.button('stencil.frameSheet').props['aria-pressed']).toBe(true);
    expect(form.button('stencil.frameRect').props['aria-pressed']).toBe(false);
    (form.numberInput('flat-sheet-length').props.onInput as (value: number) => void)(130);
    await nextTick();
    expect(store.config.flatSheetSizeX).toBe(130);
    expect(store.config.stencilSizeX).toBe(100);
    expect(all(form.root).some(element => element.props.id === 'stencil-pcb-thickness')).toBe(false);
    expect(form.numberInput('stencil-thickness')).toBeTruthy();
    click(form.advancedButton());
    await nextTick();
    expect(all(form.root).some(element => element.props.id === 'stencil-frame-width')).toBe(false);
    expect(all(form.root).some(element => element.props.id === 'stencil-pocket-clearance')).toBe(false);
    expect(form.numberInput('stencil-corner-radius')).toBeTruthy();
    click(form.button('stencil.laserCut'));
    await nextTick();
    expect(text(form.root)).toContain('stencil.laserDxfContentsSheet');
    click(form.button('stencil.fdm3d'));
    await nextTick();
    click(form.button('stencil.frameRect'));
    await nextTick();
    expect(store.config.stencilFlatSheet).toBe(false);
    expect(form.numberInput('stencil-pcb-thickness')).toBeTruthy();
    expect(text(form.root)).not.toContain('stencil.sheetSizeX');
  });
  it('preserves a fractional preset until the user adjusts the global opening scale', async () => {
    const store = useConfigStore();
    store.config.padShrink = 12.5;
    const form = mountForms('stencil');
    const slider = all(form.root).find(element => element.tag === 'input' && element.props.type === 'range'
      && element.props.id === 'stencil-default-scale')!;
    const scaleLabel = () => text(all(form.root).find(element => element.props.class === 'aperture-default-value')!);
    await nextTick();
    expect(slider?.props.value).toBe(87.5);
    expect(scaleLabel()).toBe('87.5%');
    expect(store.config.padShrink).toBe(12.5);

    (slider.props.onInput as (value: number) => void)(80);
    await nextTick();
    expect(store.config.padShrink).toBe(20);
    expect(slider.props.value).toBe(80);
    expect(scaleLabel()).toBe('80%');
  });

  it('keeps the selected thickness preset when the input is focused or cleared', async () => {
    const store = useConfigStore();
    store.config.stencilThickness = 0.2;
    const form = mountForms('stencil');
    const input = form.numberInput('stencil-thickness');
    expect(form.button('stencil.presetStandard').props['aria-pressed']).toBe(true);
    (input.props.onFocus as () => void)();
    await nextTick();
    expect(form.button('stencil.presetStandard').props['aria-pressed']).toBe(true);
    (input.props.onInput as (value: null) => void)(null);
    await nextTick();
    expect(form.button('stencil.presetStandard').props['aria-pressed']).toBe(true);
    expect(store.config.stencilThickness).toBe(0.2);
    (input.props.onBlur as () => void)();
    await nextTick();
    expect(form.button('stencil.presetStandard').props['aria-pressed']).toBe(true);
  });

  it.each([0.25, 0.3])('treats a manual %s mm adjustment separately from picking a preset', async value => {
    const store = useConfigStore();
    store.config.stencilThickness = 0.2;
    const form = mountForms('stencil');
    const input = form.numberInput('stencil-thickness');
    (input.props.onInput as (value: number) => void)(value);
    await nextTick();
    expect(store.config.stencilThickness).toBe(value);
    expect(form.pressedThickness()).toEqual([]);
    click(form.button('stencil.presetFdm'));
    await nextTick();
    expect(store.config.stencilThickness).toBe(0.3);
    expect(form.button('stencil.presetFdm').props['aria-pressed']).toBe(true);
  });

  it.each([
    ['jig', 'jig-length', 'pcbSizeX', 60],
    ['jig', 'jig-width', 'pcbSizeY', 65],
    ['jig', 'jig-thickness', 'pcbThickness', 1.4],
    ['stencil', 'stencil-pcb-thickness', 'pcbThickness', 1.4],
  ] as const)('keeps the model dimensions valid in %s when %s is cleared', async (mode, id, key, value) => {
    const store = useConfigStore();
    const form = mountForms(mode);
    const initial = store.config[key];
    const edit = form.numberInput(id).props.onInput as (next: number | null) => void;

    edit(null);
    await nextTick();
    expect(store.config[key]).toBe(initial);
    edit(value);
    await nextTick();
    expect(store.config[key]).toBe(value);
  });

  it.each([
    ['stencil-length', 'stencilSizeX'],
    ['stencil-width', 'stencilSizeY'],
  ] as const)('requires another size review after a numeric change to %s', async (id, key) => {
    const store = useConfigStore();
    const form = mountForms('jig');
    const initial = store.config[key];
    const edit = form.numberInput(id).props.onInput as (next: number | null) => void;
    store.confirmStencilSizeReview();

    edit(null);
    await nextTick();
    expect(store.config[key]).toBe(initial);
    expect(store.stencilSizeReviewed).toBe(true);
    edit(initial + 5);
    await nextTick();
    expect(store.config[key]).toBe(initial + 5);
    expect(store.stencilSizeReviewed).toBe(false);
  });

  it('retains separate advanced sections when the actual mode forms unmount and remount', async () => {
    const form = mountForms('jig');
    click(form.advancedButton());
    await nextTick();
    expect(form.advancedOpen.value).toEqual({ jig: true, stencil: false });
    form.mode.value = 'stencil';
    await nextTick();
    click(form.advancedButton());
    await nextTick();
    expect(form.advancedOpen.value).toEqual({ jig: true, stencil: true });
    form.mode.value = 'jig';
    await nextTick();
    expect(form.advancedButton().props['aria-expanded']).toBe(true);
    click(form.advancedButton());
    await nextTick();
    expect(form.advancedOpen.value).toEqual({ jig: false, stencil: true });
    form.mode.value = 'stencil';
    await nextTick();
    expect(form.advancedButton().props['aria-expanded']).toBe(true);
  });
});
