import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import * as Vue from 'vue';
import * as translations from 'vue-i18n';
import * as configStore from '../../stores/config';
import * as referenceStore from '../../stores/stencil-photo';
import * as photoDrop from '../../composables/useStencilPhotoDrop';
import * as photoTransfer from '../../composables/useStencilPhotoTransfer';
import * as matching from '../stencil-align';
import * as calibration from '../stencil-align/calibration';
import * as match from '../stencil-align/match';
import * as photoOrientation from '../stencil-align/photo-orientation';
import * as photoView from '../stencil-align/photo-view';
import * as stencilPlacement from '../stencil-placement';
import { createPinia } from 'pinia';
import { createRenderer, defineComponent, h, nextTick } from 'vue';
import { i18n } from '../../i18n';
import { useConfigStore } from '../../stores/config';
import { useStencilPhotoStore } from '../../stores/stencil-photo';

// Compile the actual SFC in client mode, then use a minimal Vue renderer to
// drive its real pointer handlers without a browser window or a CAD worker.
const { descriptor } = parse(readFileSync(new URL('../../components/StencilPhotoDialog.vue', import.meta.url), 'utf8'));
const source = compileScript(descriptor, { id: 'photo-drag', inlineTemplate: true }).content;
const javascript = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }).outputText;
const Orientation = defineComponent({ props: ['disabled', 'flipped'],
  setup: props => () => h('button', { 'data-orientation': '', disabled: props.disabled }),
});
const modules: Record<string, unknown> = {
  vue: Vue, 'vue-i18n': translations, '../stores/config': configStore, '../stores/stencil-photo': referenceStore,
  '../composables/useStencilPhotoDrop': photoDrop, '../composables/useStencilPhotoTransfer': photoTransfer,
  './StencilPhotoTransferPanel.vue': { default: defineComponent({ render: () => null }) },
  './StencilPhotoOrientation.vue': { default: Orientation }, '../lib/stencil-align': matching,
  '../lib/stencil-align/calibration': calibration, '../lib/stencil-align/match': match,
  '../lib/stencil-align/photo-orientation': photoOrientation, '../lib/stencil-align/photo-view': photoView,
  '../lib/stencil-placement': stencilPlacement,
};
const compiled = { exports: {} as { default: Vue.Component } };
new Function('require', 'exports', 'module', javascript.replace(/import\.meta\.url/g, JSON.stringify(import.meta.url)))(
  (name: string) => modules[name], compiled.exports, compiled,
);
const Dialog = compiled.exports.default;

type Node = { tag: string; parent: Node | null; children: Node[]; attrs: Record<string, unknown>; text: string };
const node = (tag: string, text = ''): Node => ({ tag, parent: null, children: [], attrs: {}, text });
const walk = (root: Node): Node[] => [root, ...root.children.flatMap(walk)];
const renderer = createRenderer<Node, Node>({
  createElement: tag => Object.assign(node(tag), {
    getScreenCTM: () => ({ inverse: () => ({}) }), focus: () => {}, setPointerCapture: () => {},
    querySelector: () => null,
  }),
  createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (el, text) => { el.text = text; },
  setElementText: (el, text) => { el.text = text; el.children = []; },
  patchProp: (el, key, _, value) => { el.attrs[key] = value; },
  insert(el, parent, anchor) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = parent;
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, el);
  },
  remove(el) { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = null; },
  parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  insertStaticContent: (content, parent, anchor) => {
    const el = node('#static', content);
    el.parent = parent;
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, el);
    return [el, el];
  },
});
const mounted: Array<() => void> = [];
const decode = vi.fn(() => new Promise<ImageBitmap>(() => {}));
let frames: Map<number, FrameRequestCallback>, frame: number;
beforeEach(() => {
  frames = new Map(); frame = 0; decode.mockClear();
  vi.stubGlobal('window', {});
  vi.stubGlobal('DOMPoint', class { constructor(readonly x: number, readonly y: number) {} matrixTransform() { return this; } });
  vi.stubGlobal('createImageBitmap', decode);
  vi.stubGlobal('requestAnimationFrame', (done: FrameRequestCallback) => { frames.set(++frame, done); return frame; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
});
afterEach(() => { for (const unmount of mounted.splice(0)) unmount(); vi.unstubAllGlobals(); });

async function setup() {
  const pinia = createPinia();
  const config = useConfigStore(pinia);
  config.setStencilPlacement('top', { x: 3, y: 9, quarter: 0 });
  useStencilPhotoStore(pinia).saveReference({ blob: new Blob(['test']), width: 180, height: 180,
    quad: [[20, 20], [160, 20], [160, 160], [20, 160]], quarter: 0, sides: ['top'],
    sheetX: config.config.stencilSizeX, sheetY: config.config.stencilSizeY });
  const app = renderer.createApp(Dialog, { modelValue: true });
  app.use(pinia).use(i18n);
  app.component('ElDialog', defineComponent({ setup: (_, { slots }) => () => h('div', [slots.default?.(), slots.footer?.()]) }));
  app.component('ElButton', defineComponent({ setup: (_, { slots }) => () => h('button', slots.default?.()) }));
  const root = node('root');
  app.mount(root); mounted.push(() => app.unmount());
  await nextTick();
  const find = (predicate: (n: Node) => boolean) => walk(root).find(predicate)!;
  const canvas = () => find(n => n.tag === 'svg' && 'onPointermove' in n.attrs);
  const classed = (name: string) => find(n => String(n.attrs.class).split(' ').includes(name));
  const corner = () => classed('corner-handle');
  function pointer(event: string, x: number, y: number, target = canvas(), id = 1) {
    (target.attrs[event] as (event: unknown) => void)({ clientX: x, clientY: y, pointerId: id, button: 0,
      type: event.slice(2).toLowerCase(), preventDefault: () => {} });
  }
  async function paint() {
    const pending = [...frames.values()]; frames.clear();
    for (const draw of pending) draw(16);
    await nextTick();
  }
  return { pointer, paint, corner, classed, canvas, find };
}

describe('stencil photo drag lifetime', () => {
  it.each(['onPointercancel', 'onLostpointercapture'])('restores an already rendered corner on %s without detecting again', async abort => {
    const dialog = await setup();
    dialog.pointer('onPointerdown', 20, 20, dialog.corner());
    dialog.pointer('onPointermove', 36, 35);
    await dialog.paint();
    expect(dialog.corner().attrs.cx).toBe(36);
    dialog.pointer(abort, 36, 35);
    await dialog.paint();
    expect(dialog.corner().attrs.cx).toBe(20);
    expect(dialog.corner().attrs.cy).toBe(20);
    expect(decode).not.toHaveBeenCalled();
  });

  it('runs detection once at the released point, ignoring later capture loss', async () => {
    const dialog = await setup();
    dialog.pointer('onPointerdown', 20, 20, dialog.corner());
    dialog.pointer('onPointermove', 25, 29);
    await dialog.paint();
    dialog.pointer('onPointerup', 30, 32);
    dialog.pointer('onLostpointercapture', 30, 32);
    await dialog.paint();
    expect(dialog.corner().attrs.cx).toBe(30);
    expect(decode).toHaveBeenCalledOnce();
  });

  it('does not rescan if the corner moves but is released at its original position', async () => {
    const dialog = await setup();
    dialog.pointer('onPointerdown', 20, 20, dialog.corner());
    dialog.pointer('onPointermove', 32, 33);
    await dialog.paint();
    dialog.pointer('onPointerup', 20, 20);
    await dialog.paint();
    expect(dialog.corner().attrs.cx).toBe(20);
    expect(decode).not.toHaveBeenCalled();
  });

  it('restores a PCB pose and preserves manual editing only if it was already open', async () => {
    const dialog = await setup();
    const orientation = () => dialog.find(n => 'data-orientation' in n.attrs);
    const path = () => dialog.classed('copy-outline').attrs.d;
    const before = path();
    const drag = async (original: unknown) => {
      dialog.pointer('onPointerdown', 90, 80, dialog.classed('copy-outline'));
      dialog.pointer('onPointermove', 100, 91);
      await dialog.paint();
      expect(path()).not.toBe(original);
      expect(orientation().attrs.disabled).toBe(true);
      dialog.pointer('onPointercancel', 100, 91);
      await dialog.paint();
    };
    await drag(before);
    expect(path()).toBe(before);
    expect(dialog.classed('manual-editor')).toBeUndefined();
    expect(orientation().attrs.disabled).toBe(false);

    (dialog.find(n => n.attrs['data-edit-photo-side'] === 'top').attrs.onClick as () => void)();
    await nextTick();
    expect(orientation().attrs.disabled).toBe(true);
    (dialog.classed('rotate-board').attrs.onClick as () => void)();
    await nextTick();
    const rotated = path();
    expect(rotated).not.toBe(before);
    await drag(rotated);
    expect(path()).toBe(rotated);
    expect(dialog.classed('manual-editor')).toBeDefined();
    expect(orientation().attrs.disabled).toBe(true);
  });
});
