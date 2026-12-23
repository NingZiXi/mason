<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import CrewCursor from './CrewCursor.vue';
import { useUiStore } from '../stores/ui';
import { findCelebrationSurface, findCelebrationTarget } from '../lib/celebration-layout';
import {
  brushWipe, clamp01, crewTrack, GATHER, jumpHeight, onFront, overshoot, rollerWipe, sample, SCENE_MS,
  squeegeeWipe, STAMPS, wipeBoxes, wipeTransforms, type Point, type Rect, type Track, type Wipe,
} from '../lib/celebration-choreography';

const ui = useUiStore();
const { t } = useI18n();
// Keep one destination for the whole scene: preview and skip may both apply
// it, but must never toggle back after the first coat has been painted.
const targetSkin = ui.skinCelebrationTarget;
const paintingSakura = targetSkin === 'sakura';
const scene = ref<HTMLElement | null>(null);
const ambience = ref<HTMLElement | null>(null);
const resultCard = ref<HTMLDialogElement | null>(null);
const phase = ref<'painting' | 'result'>('painting');
const resultFallback = ref(false);
const animations = new Set<Animation>();
const ambient = new Set<Animation>();
const timers = new Set<ReturnType<typeof setTimeout>>();
const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
let disposed = false;
let openingResult = false;
let transition: ViewTransition | null = null;
let stageStyle: HTMLStyleElement | null = null;
let sceneStartedAt: number | null = null;
const namedChips: HTMLElement[] = [];

type Coat = { id: 'header' | 'sidebar' | 'stage'; tool: 'brush' | 'roller' | 'squeegee'; wipe: Wipe; element: HTMLElement; color: string };
type Stamp = { element: HTMLElement; rect: Rect; color: string };
const coats = shallowRef<Coat[]>([]);
const stamps = shallowRef<Stamp[]>([]);
const stageRect = shallowRef<Rect>({ left: 0, top: 0, width: innerWidth, height: innerHeight });
const WET = 210;
const WAKE = 20, BURST = 34;

// The crew prints the new skin the way Mason's jigs are used: a coat of paint,
// a squeegee across the board, then the last parts pressed into place.
const actors = paintingSakura ? [
  { color: '#D85C8A', ink: '#251820', outline: '#8F385A', name: 'Sakura' },
  { color: '#E49AB5', ink: '#583044', outline: '#A35D79', name: 'Mochi' },
  { color: '#D85C8A', ink: '#FFFFFF', outline: '#F3D9E4', name: 'Peach' },
  { color: '#4169D8', ink: '#FFFFFF', outline: '#D8E1FF', name: 'Soda' },
  { color: '#4169D8', ink: '#FFFFFF', outline: '#D8E1FF', name: 'Bubbles' },
  { color: '#AD3E69', ink: '#FFFFFF', outline: '#F3D9E4', name: 'Momo' },
] as const : [
  { color: '#3E7D62', ink: '#FFFFFF', outline: '#DCEBE2', name: 'Sakura' },
  { color: '#82B39A', ink: '#203D2D', outline: '#456D56', name: 'Mochi' },
  { color: '#3E7D62', ink: '#FFFFFF', outline: '#DCEBE2', name: 'Peach' },
  { color: '#E07A3C', ink: '#FFFFFF', outline: '#FBE4D6', name: 'Soda' },
  { color: '#E07A3C', ink: '#FFFFFF', outline: '#FBE4D6', name: 'Bubbles' },
  { color: '#2E624B', ink: '#FFFFFF', outline: '#DCEBE2', name: 'Momo' },
] as const;
const lines: Partial<Record<number, { key: string; at: number }>> = {
  0: { key: 'skin.bubblePaint', at: 820 },
  2: { key: 'skin.bubblePull', at: 1500 },
  5: { key: 'skin.bubbleDone', at: 3100 },
};
const steps = [
  { key: 'skin.stepPaint', from: 0, to: 1650 },
  { key: 'skin.stepPrint', from: 1650, to: 3500 },
  { key: 'skin.stepTouch', from: 3500, to: SCENE_MS },
] as const;
const celebrationStyle = {
  '--celebration-color': actors[0].color,
  '--celebration-accent': actors[3].color,
  '--celebration-soft': paintingSakura ? '#F3D9E4' : '#82B39A',
};
let tracks: Track[] = [];

const boxStyle = (rect: Rect) => ({ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
/** Repeatable scatter: the scene looks lively but never differs between runs. */
const scatter = (index: number, salt: number) => { const x = Math.sin(index * 127.1 + salt * 311.7) * 43758.5453; return x - Math.floor(x); };
const particleKind = (index: number) => paintingSakura
  ? (index % 3 === 0 ? 'is-bubble' : 'is-petal') : (index % 3 === 0 ? 'is-bead' : 'is-leaf');
const particleColor = (index: number) => [actors[0].color, actors[1].color, actors[3].color][index % 3];

// The pin is an SVG detail inside the actual header Logo, too small to be
// selected as a standalone control by the visibility helper.
function launchPoint(): Point {
  const logo = findCelebrationTarget(['.brand-logo']);
  const pin = logo?.element.querySelector('.brand-end')?.getBoundingClientRect();
  return pin ? { x: pin.left + pin.width / 2, y: pin.top + pin.height / 2 } : logo?.point ?? { x: 40, y: 40 };
}

function plan() {
  const header = findCelebrationSurface(['.app-header']);
  const sidebar = findCelebrationSurface(['.sidebar-shell']);
  const preview = findCelebrationSurface(['.app-preview']);
  const next: Coat[] = [];
  if (header) next.push({ id: 'header', tool: 'brush', wipe: brushWipe(header.rect), element: header.element, color: actors[0].color });
  if (sidebar) next.push({ id: 'sidebar', tool: 'roller', wipe: rollerWipe(sidebar.rect), element: sidebar.element, color: actors[1].color });
  if (preview) {
    // The WebGL workspace extends behind the sidebar; print its exposed part.
    const rect = { ...preview.rect };
    const left = sidebar ? Math.max(rect.left, sidebar.rect.left + sidebar.rect.width) : rect.left;
    rect.width -= left - rect.left;
    rect.left = left;
    if (rect.width >= 100 && rect.height >= 100) {
      stageRect.value = rect;
      next.push({ id: 'stage', tool: 'squeegee', wipe: squeegeeWipe(rect), element: preview.element, color: actors[2].color });
    }
  }
  coats.value = next;
  const used = new Set<Element>();
  stamps.value = [['.export-actions'], ['.mode-switch', '.settings-btn']].flatMap((selectors, index) => {
    const target = findCelebrationTarget(selectors, used);
    if (!target) return [];
    used.add(target.element);
    const { left, top, width, height } = target.element.getBoundingClientRect();
    return [{ element: target.element, rect: { left, top, width, height }, color: actors[4 + index].color }];
  });

  const origin = launchPoint();
  const wipe = (id: Coat['id']) => next.find(coat => coat.id === id)?.wipe;
  const headerWipe = wipe('header'), sidebarWipe = wipe('sidebar'), stageWipe = wipe('stage');
  const stage = stageRect.value, gap = Math.min(78, stage.width / 7);
  type Legs = Parameters<typeof crewTrack>[1][number][];
  tracks = actors.map((_, actor) => {
    const legs: Legs = [];
    if (actor === 0 && headerWipe) legs.push({ start: headerWipe.start - 60, end: headerWipe.end, flight: 340, at: (_u, time) => onFront(headerWipe, time, 8, -5) });
    if (actor === 1 && sidebarWipe) legs.push({ start: sidebarWipe.start - 60, end: sidebarWipe.end, flight: 460,
      at: (u, time) => onFront(sidebarWipe, time, sidebarWipe.rect.width * .2 * Math.sin(u * Math.PI * 3), -30) });
    if ((actor === 2 || actor === 3) && stageWipe) legs.push({ start: stageWipe.start - 200, end: stageWipe.end, flight: 780,
      at: (_u, time) => onFront(stageWipe, time, (actor === 2 ? -1 : 1) * Math.max(20, stageWipe.rect.width / 2 - 70), -26) });
    const stamp = actor > 3 ? stamps.value[actor - 4] : undefined;
    if (stamp) {
      const at = STAMPS[actor - 4], point = { x: stamp.rect.left + stamp.rect.width / 2, y: stamp.rect.top + stamp.rect.height * .6 };
      // Hover above the control, then press straight down on the beat.
      legs.push({ start: at - 170, end: at + 180, flight: 640,
        at: u => ({ x: point.x, y: point.y - 26 * (1 - Math.min(1, u * 2.06)) ** 2 }) });
    }
    legs.push({ start: GATHER, end: SCENE_MS, flight: 520, at: (_u, time) => ({
      x: stage.left + stage.width / 2 + (actor - 2.5) * gap - 12,
      y: stage.top + stage.height * .56 + (actor % 2 ? 10 : 0) - jumpHeight(time, actor),
    }) });
    return crewTrack(origin, legs);
  });
}

function later(callback: () => void, delay: number) {
  const timer = setTimeout(() => {
    timers.delete(timer);
    if (!disposed) callback();
  }, delay);
  timers.add(timer);
}

type Timing = KeyframeAnimationOptions & { pool?: Set<Animation> };
function animate(element: Element | null | undefined, frames: Keyframe[], { pool = animations, ...options }: Timing) {
  if (!element) return;
  const animation = element.animate(frames, { fill: 'both', easing: 'linear', ...options });
  if (sceneStartedAt !== null) animation.startTime = sceneStartedAt;
  pool.add(animation);
}

function stopScene() {
  timers.forEach(clearTimeout);
  timers.clear();
  animations.forEach(animation => animation.cancel());
  animations.clear();
  transition?.skipTransition();
  transition = null;
  releaseCapture();
  window.removeEventListener('resize', onLayoutChange);
  window.removeEventListener('pointerdown', onPointerDown, true);
  document.removeEventListener('scroll', onLayoutChange, true);
  document.removeEventListener('visibilitychange', onVisibilityChange);
}

function releaseCapture() {
  stageStyle?.remove();
  stageStyle = null;
  namedChips.splice(0).forEach(element => { element.style.viewTransitionName = ''; });
  document.documentElement.classList.remove('skin-renovating', 'skin-capturing');
}

function onLayoutChange() {
  if (phase.value === 'painting') void showResult();
}

function onVisibilityChange() {
  if (document.hidden) onLayoutChange();
}

/** Captured elements receive no hits of their own, so aim by position. */
function onPointerDown(event: PointerEvent) {
  if (phase.value !== 'painting') return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const skip = scene.value?.parentElement?.querySelector('.skin-skip')?.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  if (skip && x >= skip.left && x <= skip.right && y >= skip.top && y <= skip.bottom) { void showResult(); return; }
  if (sceneStartedAt === null) return;
  const time = Number(document.timeline.currentTime ?? 0) - sceneStartedAt;
  const reach = tracks.map(({ launch, at }) => {
    const point = at(time);
    return time < launch ? Infinity : Math.hypot(point.x + 14 - x, point.y + 18 - y);
  });
  const actor = reach.indexOf(Math.min(...reach));
  if (reach[actor] < 42) poke(actor);
}

function poke(actor: number) {
  const cursor = scene.value?.querySelector(`[data-actor="${actor}"]`);
  const play = (selector: string, frames: Keyframe[], duration: number) => {
    const element = cursor?.querySelector(selector);
    if (element) animations.add(element.animate(frames, { duration, easing: 'ease-out' }));
  };
  play('.cursor-poke', [
    { transform: 'none' }, { transform: 'translateY(4px) scale(1.18, .8)', offset: .14 },
    { transform: 'translateY(-26px) rotate(-16deg) scale(.94, 1.1)', offset: .42 },
    { transform: 'translateY(-22px) rotate(14deg)', offset: .6 },
    { transform: 'translateY(2px) scale(1.12, .88)', offset: .84 }, { transform: 'none' },
  ], 620);
  play('.cursor-ouch', [
    { opacity: 0, transform: 'translateY(6px) scale(.8)' }, { opacity: 1, transform: 'none', offset: .16 },
    { opacity: 1, transform: 'none', offset: .8 }, { opacity: 0, transform: 'translateY(-4px)' },
  ], 1100);
}

function animateCoat(root: HTMLElement, coat: Coat, index: number, revealing: boolean) {
  const { wipe } = coat, from = wipe.start, duration = wipe.end - wipe.start;
  const window = sample(wipe.start, wipe.end, time => ({ transform: wipeTransforms(wipe.axis, wipe.front(time)).window }));
  const content = sample(wipe.start, wipe.end, time => ({ transform: wipeTransforms(wipe.axis, wipe.front(time)).content }));
  if (revealing) {
    animate(document.documentElement, window, { duration, delay: from, pseudoElement: `::view-transition-image-pair(mason-${coat.id})` });
    animate(document.documentElement, content, { duration, delay: from, pseudoElement: `::view-transition-new(mason-${coat.id})` });
  }
  const layer = root.querySelector(`[data-coat="${index}"]`);
  animate(layer?.querySelector('.wet'), window, { duration, delay: from });
  animate(layer?.querySelector('.wet-content'), content, { duration, delay: from });
  animate(layer, [{ opacity: 1 }, { opacity: 0 }], { duration: 480, delay: wipe.end - 60, easing: 'ease-out' });

  const tool = root.querySelector(`[data-tool="${index}"]`);
  animate(tool, sample(wipe.start, wipe.end, time => {
    const point = onFront(wipe, time, 0);
    return { transform: `translate3d(${point.x.toFixed(2)}px, ${point.y.toFixed(2)}px, 0) rotate(${wipe.front(time).tilt.toFixed(3)}deg)` };
  }), { duration, delay: from });
  const lift = wipe.axis === 'y' ? 'translateY(-34px)' : 'translateX(-34px)';
  animate(tool?.firstElementChild, [
    { opacity: 0, transform: `${lift} scale(.7)`, easing: 'cubic-bezier(.2, .9, .3, 1.25)' },
    { opacity: 1, transform: 'none', offset: 300 / (duration + 520) },
    { opacity: 1, transform: 'none', offset: 1 - 180 / (duration + 520), easing: 'ease-in' },
    { opacity: 0, transform: `${lift} scale(.86)` },
  ], { duration: duration + 520, delay: from - 320 });
  // The paste ahead of the blade churns sideways and is used up on the way.
  animate(tool?.querySelector('.paste-wave'), [{ transform: 'translateX(-112px)' }, { transform: 'translateX(0)' }], { duration, delay: from });
  animate(tool?.querySelector('.paste'), [
    { transform: 'scaleY(.2)' }, { transform: 'scaleY(1)', offset: .14 }, { transform: 'scaleY(.9)', offset: .55 }, { transform: 'scaleY(.25)' },
  ], { duration, delay: from });
  // Stripes sliding across a clipped tube read as a turning roller.
  animate(tool?.querySelector('.roller-nap'), [{ transform: 'translateY(-60%)' }, { transform: 'translateY(0)' }], { duration, delay: from });
}

function animateStamp(root: HTMLElement, index: number, revealing: boolean) {
  const at = STAMPS[index];
  if (revealing) {
    const name = `mason-chip-${index}`;
    animate(document.documentElement, [
      { transform: 'none' }, { transform: 'scale(.9, .8)', offset: .16 }, { transform: 'scale(1.09, 1.12)', offset: .46 },
      { transform: 'scale(.98)', offset: .74 }, { transform: 'none' },
    ], { duration: 460, delay: at, pseudoElement: `::view-transition-image-pair(${name})` });
    animate(document.documentElement, [{ opacity: 1 }, { opacity: 0 }], { duration: 90, delay: at + 40, pseudoElement: `::view-transition-old(${name})` });
    animate(document.documentElement, [{ opacity: 0 }, { opacity: 1 }], { duration: 60, delay: at + 30, pseudoElement: `::view-transition-new(${name})` });
  }
  const layer = root.querySelector(`[data-stamp="${index}"]`);
  animate(layer?.querySelector('.stamp-ring'), [
    { opacity: 0, transform: 'scale(.9)' }, { opacity: .9, transform: 'scale(1)', offset: .12 }, { opacity: 0, transform: 'scale(1.28, 1.7)' },
  ], { duration: 560, delay: at + 50, easing: 'cubic-bezier(.16, 1, .3, 1)' });
  layer?.querySelectorAll('.stamp-spark').forEach((spark, i, all) => {
    const angle = (i / all.length) * Math.PI * 2 + .3, x = Math.cos(angle) * (stamps.value[index].rect.width / 2 + 16), y = Math.sin(angle) * 34;
    animate(spark, [
      { opacity: 0, transform: `translate(${x * .5}px, ${y * .4}px) scale(.3)` },
      { opacity: 1, transform: `translate(${x * .92}px, ${y * .9}px) scale(1.2)`, offset: .3 },
      { opacity: 0, transform: `translate(${x * 1.12}px, ${y * 1.2}px) scale(.3)` },
    ], { duration: 520, delay: at + 60 + i * 12, easing: 'ease-out' });
  });
}

function animateActor(cursor: Element, actor: number) {
  const { launch, at } = tracks[actor];
  const duration = SCENE_MS - launch;
  animate(cursor, sample(launch, SCENE_MS, time => {
    const { x, y } = at(time);
    return { transform: `translate3d(${(x - 4).toFixed(2)}px, ${(y - 3).toFixed(2)}px, 0)` };
  }), { duration, delay: launch });
  animate(cursor.querySelector('.cursor-pose'), sample(launch, SCENE_MS, time => {
    // Lean into the motion and stretch with speed, like a hand-drawn arrow.
    const before = at(Math.max(launch, time - 24)), after = at(Math.min(SCENE_MS, time + 24));
    const vx = (after.x - before.x) / 48, vy = (after.y - before.y) / 48;
    const lean = Math.max(-18, Math.min(18, vx * 9)), stretch = Math.min(.12, Math.abs(vy) * .07);
    const appear = overshoot(clamp01((time - launch) / 320));
    return { transform: `rotate(${lean.toFixed(2)}deg) scale(${(appear * (1 - stretch)).toFixed(3)}, ${(appear * (1 + stretch)).toFixed(3)})`,
      opacity: clamp01((time - launch) / 110) };
  }), { duration, delay: launch });
  animate(cursor.querySelector('.cursor-tag'), [
    { opacity: 0, transform: 'translate(-6px, -4px) scale(.8)' }, { opacity: 1, transform: 'none' },
  ], { duration: 320, delay: launch + 260, easing: 'cubic-bezier(.22, 1.4, .36, 1)' });
  for (const [i, blink] of [900 + actor * 230, 2500 + actor * 170, 4180 + actor * 40].entries()) {
    // Only the last blink holds its fill, so earlier ones cannot override it.
    animate(cursor.querySelector('.crew-eyes'), [{ transform: 'none' }, { transform: 'scaleY(.12)', offset: .5 }, { transform: 'none' }],
      { duration: 150, delay: launch + blink > SCENE_MS ? SCENE_MS - 200 : blink, fill: i === 2 ? 'forwards' : 'none' });
  }
  const line = lines[actor];
  if (line) animate(cursor.querySelector('.cursor-line'), [
    { opacity: 0, transform: 'translateY(6px) scale(.9)' }, { opacity: 1, transform: 'none', offset: .14 },
    { opacity: 1, transform: 'none', offset: .84 }, { opacity: 0, transform: 'translateY(-4px)' },
  ], { duration: 1250, delay: line.at });
}

function animateParticles() {
  const root = ambience.value, wipe = coats.value.find(coat => coat.id === 'stage')?.wipe;
  if (!root) return;
  const stage = stageRect.value;
  root.querySelectorAll('.wake').forEach((piece, i) => {
    if (!wipe) return;
    // Released where the blade has just been, spread along its whole length.
    const at = wipe.start + 260 + (wipe.end - wipe.start - 420) * i / WAKE;
    const start = onFront(wipe, at, (scatter(i, 1) - .5) * stage.width * .86, -26);
    const rise = 70 + scatter(i, 2) * 110, drift = (scatter(i, 3) - .5) * 90, size = .6 + scatter(i, 4) * .8;
    animate(piece, sample(0, 1100, time => {
      const u = time / 1100, sway = Math.sin(u * 7 + i) * 9;
      return { opacity: Math.min(1, u * 8) * Math.min(1, (1 - u) * 2.4),
        transform: `translate3d(${(start.x + drift * u + sway).toFixed(1)}px, ${(start.y - rise * (1 - (1 - u) ** 2)).toFixed(1)}px, 0) rotate(${(u * 240 * (i % 2 ? 1 : -1)).toFixed(0)}deg) scale(${size.toFixed(2)})` };
    }, 70), { duration: 1100, delay: at, pool: ambient });
  });
  // The last burst outlives the scene and keeps drifting down behind the card.
  const cx = stage.left + stage.width / 2, cy = stage.top + stage.height * .52;
  root.querySelectorAll('.burst').forEach((piece, i) => {
    const angle = -Math.PI / 2 + (scatter(i, 5) - .5) * 2.7, speed = 190 + scatter(i, 6) * 330;
    const vx = Math.cos(angle) * speed * 1.35, vy = Math.sin(angle) * speed, size = .7 + scatter(i, 7) * .9;
    animate(piece, sample(0, 3000, time => {
      const s = time / 1000, settle = 1 - Math.exp(-s * 2.1);
      return { opacity: Math.min(1, s * 12) * clamp01((3 - s) * 1.4),
        transform: `translate3d(${(cx + vx * settle + Math.sin(s * 3 + i) * 16 * s).toFixed(1)}px, ${(cy + vy * settle + 74 * s * s * .6 + 40 * s).toFixed(1)}px, 0) rotate(${(s * (110 + i * 9) * (i % 2 ? 1 : -1)).toFixed(0)}deg) scale(${size.toFixed(2)})` };
    }, 90), { duration: 3000, delay: 4560 + (i % 6) * 26, pool: ambient });
  });
}

function captureStyles(): string {
  const rules = coats.value.map(({ id, wipe, element }) => {
    const { left, top, width, height } = element.getBoundingClientRect(), { rect } = wipe;
    const boxes = wipeBoxes(wipe, { left, top, width, height });
    const inset = [rect.top - top, left + width - rect.left - rect.width, top + height - rect.top - rect.height, rect.left - left];
    const start = wipeTransforms(wipe.axis, wipe.front(wipe.start));
    return `html::view-transition-group(mason-${id}) { clip-path: inset(${inset.map(v => `${Math.max(0, v)}px`).join(' ')}); }
html::view-transition-image-pair(mason-${id}) { inset: auto; overflow: clip; ${boxes.window} transform: ${start.window}; }
html::view-transition-new(mason-${id}) { inset: auto; ${boxes.content} transform: ${start.content}; }`;
  });
  return rules.join('\n');
}

async function prepareReveal() {
  if (disposed || openingResult || phase.value !== 'painting') return false;
  if (typeof document.startViewTransition !== 'function') return false;
  // One snapshot keeps every old pixel, including WebGL. The new panels stay
  // live above it, each inside a window that only the compositor moves.
  const root = document.documentElement;
  root.classList.add('skin-renovating', 'skin-capturing');
  stageStyle = document.createElement('style');
  stageStyle.textContent = captureStyles();
  document.head.append(stageStyle);
  stamps.value.forEach(({ element }, index) => { element.style.viewTransitionName = `mason-chip-${index}`; namedChips.push(element); });
  try {
    const current = document.startViewTransition(async () => {
      if (disposed || openingResult) return;
      root.classList.remove('skin-capturing');
      ui.previewCelebrationSkin();
      await nextTick();
    });
    transition = current;
    // A skipped transition can reject ready; both promises are handled even
    // when Escape or an unmount interrupts the capture before it finishes.
    void current.finished.catch(() => {});
    await current.ready;
    return !disposed && !openingResult && phase.value === 'painting';
  } catch {
    // An interrupted capture was already cleaned by stopScene(). Its pending
    // promise must not touch a subsequent celebration's global styling.
    if (disposed || openingResult || phase.value !== 'painting') return false;
    transition?.skipTransition();
    transition = null;
    releaseCapture();
    // Older WebViews finish the makeover together instead of changing all
    // unpainted controls at the start of the scene.
    if (!disposed && !openingResult) ui.setSkin(ui.skinBeforeCelebration);
    return false;
  }
}

async function openResult() {
  await nextTick();
  for (let attempt = 0; attempt < 3 && !disposed; attempt++) {
    const card = resultCard.value;
    if (card?.isConnected) {
      if (card.open && card.matches(':modal')) return;
      try {
        if (card.open) card.close();
        card.showModal();
        if (card.open) return;
      } catch { /* Retry after layout, then show the visible fallback below. */ }
    }
    await new Promise(resolve => setTimeout(resolve, 32));
  }
  if (disposed || !resultCard.value) return;
  resultFallback.value = true;
  resultCard.value.open = true;
  await nextTick();
  resultCard.value.querySelector<HTMLButtonElement>('.skin-keep')?.focus();
}

async function showResult() {
  if (disposed || openingResult || phase.value === 'result') return;
  openingResult = true;
  const current = transition;
  stopScene();
  // View-transition snapshots paint above dialogs. Release that layer before
  // opening the result, including when the user skips during initial capture.
  if (current) await current.finished.catch(() => {});
  if (disposed) return;
  ui.previewCelebrationSkin();
  phase.value = 'result';
  await openResult();
  openingResult = false;
}

function finish() {
  resultCard.value?.close();
  ui.endSkinCelebration(true);
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Tab' && resultFallback.value && phase.value === 'result') {
    const buttons = [...resultCard.value?.querySelectorAll<HTMLButtonElement>('button') ?? []];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    event.preventDefault();
    buttons[(index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
    return;
  }
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.repeat || openingResult) return;
  if (phase.value === 'painting') void showResult();
  else finish();
}

onMounted(async () => {
  document.addEventListener('keydown', onKeydown, true);
  const root = scene.value;
  if (!root || typeof root.animate !== 'function') {
    void showResult();
    return;
  }

  // Always reach the result even if a browser capture fails to become ready.
  later(() => void showResult(), SCENE_MS + 1800);
  plan();
  await nextTick();
  if (disposed || openingResult || phase.value !== 'painting') return;
  window.addEventListener('resize', onLayoutChange);
  window.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('scroll', onLayoutChange, true);
  document.addEventListener('visibilitychange', onVisibilityChange);
  const revealing = await prepareReveal();
  if (disposed || openingResult || phase.value !== 'painting') return;
  // Capturing pauses rendering for a moment; nothing moves until it is over.
  sceneStartedAt = Number(document.timeline.currentTime ?? performance.now());
  ui.skinCelebrationPlaying = true;
  coats.value.forEach((coat, index) => animateCoat(root, coat, index, revealing));
  stamps.value.forEach((_, index) => animateStamp(root, index, revealing));
  root.querySelectorAll('.soda-cursor').forEach((cursor, actor) => animateActor(cursor, actor));
  animateParticles();
  if (revealing) {
    // The sidebar handle floats above the board; repaint it as the blade passes.
    if (document.querySelector('.sidebar-toggle')) {
      animate(document.documentElement, [{ opacity: 1 }, { opacity: 0 }], { duration: 160, delay: 2200, pseudoElement: '::view-transition-old(mason-toggle)' });
      animate(document.documentElement, [{ opacity: 0 }, { opacity: 1 }], { duration: 160, delay: 2200, pseudoElement: '::view-transition-new(mason-toggle)' });
    }
    // Slivers between panels, follow at the end.
    animate(document.documentElement, [{ opacity: 1 }, { opacity: 0 }], { duration: 300, delay: 3700, pseudoElement: '::view-transition-group(mason-before)' });
  }
  const caption = root.querySelector('.painting-caption');
  animate(caption, [
    { opacity: 0, transform: 'translateY(14px) scale(.94)', easing: 'cubic-bezier(.22, 1, .36, 1)' }, { opacity: 1, transform: 'none', offset: .07 },
    { opacity: 1, transform: 'none', offset: .95, easing: 'ease-in' }, { opacity: 0, transform: 'translateY(-6px) scale(.97)' },
  ], { duration: SCENE_MS - 150, delay: 150 });
  caption?.querySelectorAll('.caption-step').forEach((step, index) => {
    const { from, to } = steps[index], duration = to - from + 240;
    animate(step, [
      { opacity: 0, transform: 'translateY(100%)', easing: 'cubic-bezier(.22, 1, .36, 1)' }, { opacity: 1, transform: 'none', offset: 240 / duration },
      { opacity: 1, transform: 'none', offset: 1 - 240 / duration, easing: 'ease-in' }, { opacity: index === 2 ? 1 : 0, transform: index === 2 ? 'none' : 'translateY(-100%)' },
    ], { duration, delay: from });
  });
  caption?.querySelectorAll('.caption-dot i').forEach((dot, index) => {
    const { from, to } = steps[index];
    animate(dot, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: to - from, delay: from });
  });
  later(() => void showResult(), SCENE_MS);
});

onBeforeUnmount(() => {
  disposed = true;
  stopScene();
  ambient.forEach(animation => animation.cancel());
  ui.skinCelebrationPlaying = false;
  document.removeEventListener('keydown', onKeydown, true);
  resultCard.value?.close();
  // Also release the store lock if the owning app is unexpectedly unmounted.
  if (ui.skinCelebrationActive) ui.endSkinCelebration(false);
});
</script>

<template>
  <Teleport to="body">
    <div class="skin-celebration" :style="celebrationStyle" :data-target-skin="targetSkin">
      <div v-if="phase === 'painting'" ref="scene" class="skin-painting">
        <div v-for="(coat, index) in coats" :key="`coat-${coat.id}`" :data-coat="index" class="coat" :style="{ ...boxStyle(coat.wipe.rect), '--paint': coat.color }" aria-hidden="true">
          <div class="wet" :class="`wet-${coat.wipe.axis}`" :style="{ '--wet': `${WET}px` }">
            <svg class="wet-content" :width="coat.wipe.rect.width" :height="coat.wipe.rect.height">
              <defs><pattern :id="`pads-${coat.id}`" width="132" height="96" patternUnits="userSpaceOnUse">
                <g fill="var(--paint)"><rect v-for="n in 5" :key="n" :x="6 + n * 11" y="14" width="6" height="16" rx="2" /><rect v-for="n in 5" :key="`b${n}`" :x="6 + n * 11" y="44" width="6" height="16" rx="2" />
                  <rect x="92" y="18" width="14" height="10" rx="3" /><rect x="112" y="18" width="14" height="10" rx="3" /><circle cx="99" cy="52" r="5" /><circle cx="116" cy="52" r="5" /><circle cx="99" cy="70" r="5" /><circle cx="116" cy="70" r="5" /></g>
              </pattern></defs>
              <rect width="100%" height="100%" fill="var(--paint)" opacity=".2" />
              <rect v-if="coat.id === 'stage'" width="100%" height="100%" :fill="`url(#pads-${coat.id})`" opacity=".5" />
            </svg>
          </div>
        </div>
        <div v-for="(coat, index) in coats" :key="`tool-${coat.id}`" :data-tool="index" class="tool" :style="{ '--paint': coat.color, '--tool-length': `${coat.wipe.axis === 'x' ? coat.wipe.rect.height : coat.wipe.rect.width}px` }" aria-hidden="true">
          <div class="tool-body" :class="`tool-${coat.tool}`">
            <template v-if="coat.tool === 'brush'"><i class="brush-bristles" /><i class="brush-ferrule" /></template>
            <template v-else-if="coat.tool === 'roller'"><i class="roller-frame" /><span class="roller-tube"><i class="roller-nap" /></span></template>
            <template v-else>
              <span class="paste"><svg class="paste-wave" height="26" aria-hidden="true"><defs><pattern id="paste-wave" width="56" height="26" patternUnits="userSpaceOnUse"><path d="M0 0h56v9c-5 0-7 9-14 9s-8-6-14-6-7 11-14 11S5 9 0 9Z" fill="var(--paint)" /></pattern></defs>
                <rect width="100%" height="26" fill="url(#paste-wave)" /></svg></span>
              <i class="squeegee-lip" /><i class="squeegee-bar" /><i class="squeegee-grip" /><i class="squeegee-grip is-right" />
            </template>
          </div>
        </div>
        <div v-for="(stamp, index) in stamps" :key="`stamp-${index}`" :data-stamp="index" class="stamp" :style="{ ...boxStyle(stamp.rect), '--paint': stamp.color }" aria-hidden="true">
          <i class="stamp-ring" /><i v-for="n in 8" :key="n" class="stamp-spark" />
        </div>
        <div v-for="(actor, index) in actors" :key="actor.name" :data-actor="index" class="soda-cursor" :style="{ '--cursor-color': actor.color, '--cursor-ink': actor.ink, '--cursor-outline': actor.outline }" aria-hidden="true">
          <div class="cursor-pose"><div class="cursor-poke">
            <CrewCursor class="cursor-pointer" :color="actor.color" :ink="actor.ink" :outline="actor.outline" />
            <span class="cursor-tag">{{ actor.name }}</span>
          </div></div>
          <span v-if="lines[index]" class="cursor-bubble cursor-line" :class="{ 'is-below': index === 0 || index === 5 }">{{ t(lines[index]!.key) }}</span>
          <span class="cursor-bubble cursor-ouch" :class="{ 'is-below': index === 0 || index > 3, 'is-left': index === 3 }">{{ t('skin.bubblePoke') }}</span>
        </div>
        <div class="painting-caption" role="status" :aria-label="t('skin.performing', { skin: t(`skin.${targetSkin}`) })" :style="{ left: `${stageRect.left + stageRect.width / 2}px` }">
          <span class="caption-steps" aria-hidden="true"><span v-for="step in steps" :key="step.key" class="caption-step">{{ t(step.key, { skin: t(`skin.${targetSkin}`) }) }}</span></span>
          <span class="caption-dots" aria-hidden="true"><span v-for="step in steps" :key="step.key" class="caption-dot"><i /></span></span>
        </div>
      </div>
      <div ref="ambience" class="skin-ambience" aria-hidden="true">
        <i v-for="n in WAKE" :key="`w${n}`" class="particle wake" :class="particleKind(n)" :style="{ '--particle': particleColor(n) }" />
        <i v-for="n in BURST" :key="`b${n}`" class="particle burst" :class="particleKind(n)" :style="{ '--particle': particleColor(n) }" />
      </div>
      <button v-if="phase === 'painting'" class="skin-skip" type="button" @click="showResult">{{ t('skin.skip') }}<kbd>Esc</kbd></button>

      <div v-if="resultFallback" class="skin-result-backdrop" />
      <dialog ref="resultCard" class="skin-result" :class="{ 'is-returning': ui.skinCelebrationWasUnlocked, 'is-fallback': resultFallback }" aria-modal="true" aria-labelledby="skin-result-title" aria-describedby="skin-result-description" @cancel.prevent="finish">
        <div v-if="!ui.skinCelebrationWasUnlocked" class="skin-art" aria-hidden="true">
          <span class="art-orbit orbit-one" /><span class="art-orbit orbit-two" /><span class="art-orbit orbit-three" />
          <svg viewBox="0 0 120 120" width="120" height="120" fill="none">
            <path d="M48 27V17c0-3 3-5 6-5h12c3 0 6 2 6 5v10l10 16c3 5 4 10 4 15v36c0 8-6 14-14 14H48c-8 0-14-6-14-14V58c0-5 1-10 4-15l10-16Z" fill="var(--surface-raised)" stroke="var(--bg-brand)" stroke-width="2.5" />
            <rect x="46" y="13" width="28" height="10" rx="5" fill="var(--bg-brand)" />
            <path d="M36 63c16-8 32 8 48 0v29c0 8-5 14-13 14H49c-8 0-13-6-13-14V63Z" fill="var(--bg-brand)" opacity=".16" />
            <path d="M60 62c-12-14-27 5 0 22 27-17 12-36 0-22Z" fill="var(--bg-brand)" />
            <circle cx="48" cy="47" r="3" fill="var(--brand-accent)" /><circle cx="70" cy="53" r="2.5" fill="var(--bg-brand)" /><circle cx="73" cy="90" r="3" fill="var(--brand-accent)" />
            <path d="M95 25v12M89 31h12M20 75v8M16 79h8" stroke="var(--brand-accent)" stroke-width="2.5" stroke-linecap="round" />
          </svg>
        </div>
        <div v-else class="returning-art" aria-hidden="true">
          <CrewCursor v-for="(actor, index) in actors" :key="actor.name" class="returning-cursor" :style="{ '--i': index }"
            :color="actor.color" :ink="actor.ink" :outline="actor.outline" />
        </div>
        <span v-if="!ui.skinCelebrationWasUnlocked" class="unlock-eyebrow">NEW SKIN</span>
        <h2 id="skin-result-title">{{ t(ui.skinCelebrationWasUnlocked ? 'skin.returningTitle' : 'skin.unlockedTitle') }}</h2>
        <div v-if="!ui.skinCelebrationWasUnlocked" class="unlocked-skin-name">{{ t('skin.sakura') }}</div>
        <p id="skin-result-description">{{ t(ui.skinCelebrationWasUnlocked ? 'skin.returningDescription' : 'skin.description', { skin: t(`skin.${targetSkin}`) }) }}</p>
        <div class="skin-result-actions">
          <button class="skin-keep" type="button" autofocus @click="finish">{{ t(ui.skinCelebrationWasUnlocked ? 'skin.continue' : 'skin.keep') }}<span v-if="!ui.skinCelebrationWasUnlocked" aria-hidden="true">♡</span></button>
        </div>
      </dialog>
    </div>
  </Teleport>
</template>

<style scoped>
.skin-celebration { position: fixed; inset: 0; z-index: 4200; pointer-events: none; }
.skin-painting, .skin-ambience { position: absolute; inset: 0; overflow: hidden; }
.skin-painting { pointer-events: auto; }
.coat { position: absolute; overflow: clip; }
/* A strip of fresh paint follows each tool and dries towards its far edge. The
   pattern inside is counter-moved, so printed pads stay put while it passes. */
.wet { position: absolute; overflow: clip; will-change: transform; }
.wet-y { left: -120px; right: -120px; top: calc(var(--wet) * -1); height: var(--wet); transform-origin: 50% 100%; mask-image: linear-gradient(to top, #000, transparent); }
.wet-x { top: 0; bottom: 0; left: calc(var(--wet) * -1); width: var(--wet); transform-origin: 100% 50%; mask-image: linear-gradient(to left, #000, transparent); }
.wet-content { position: absolute; will-change: transform; }
.wet-y .wet-content { left: 120px; top: var(--wet); transform-origin: 50% 0; }
.wet-x .wet-content { left: var(--wet); top: 0; transform-origin: 0 50%; }

.tool { position: absolute; left: 0; top: 0; width: 0; height: 0; will-change: transform; }
.tool-body { position: absolute; opacity: 0; }
.tool-body i { position: absolute; display: block; }
.tool-brush { left: -30px; top: calc(var(--tool-length) / -2 - 3px); width: 34px; height: calc(var(--tool-length) + 6px); }
.brush-bristles { right: 0; top: 0; bottom: 0; width: 20px; border-radius: 4px 10px 10px 4px; background: repeating-linear-gradient(to bottom, var(--paint) 0 4px, color-mix(in srgb, var(--paint) 82%, #000) 4px 5px); }
.brush-ferrule { left: 0; top: 3px; bottom: 3px; width: 15px; border-radius: 6px 2px 2px 6px; background: linear-gradient(to right, #F4F6F8, #B9C2CA); box-shadow: inset -2px 0 rgb(40 50 60 / 18%); }
.tool-roller { left: calc(var(--tool-length) / -2); top: -30px; width: var(--tool-length); height: 34px; }
.roller-tube { position: absolute; inset: 4px 10px 0; overflow: clip; border-radius: 9px; background: var(--paint); box-shadow: 0 6px 14px rgb(30 34 40 / 16%); }
.roller-tube::after { content: ''; position: absolute; inset: 0; background: linear-gradient(to bottom, rgb(255 255 255 / 45%), transparent 42%, rgb(0 0 0 / 16%)); }
.roller-tube .roller-nap { left: 0; right: 0; bottom: 0; height: 900px; background: repeating-linear-gradient(172deg, transparent 0 9px, rgb(255 255 255 / 28%) 9px 12px); will-change: transform; }
.roller-frame { left: 2px; right: 2px; top: 13px; height: 12px; border-radius: 6px; background: #8D99A3; }
.tool-squeegee { left: calc(var(--tool-length) / -2 - 8px); top: -36px; width: calc(var(--tool-length) + 16px); height: 58px; }
.squeegee-bar { left: 0; right: 0; top: 0; height: 24px; border-radius: 8px; background: linear-gradient(to bottom, #F7F9FA, #C9D1D7 48%, #A9B4BC); box-shadow: 0 8px 20px rgb(30 34 40 / 18%), inset 0 -1px rgb(40 50 60 / 20%); }
.squeegee-lip { left: 5px; right: 5px; top: 22px; height: 16px; border-radius: 0 0 4px 4px; background: linear-gradient(to bottom, color-mix(in srgb, var(--paint) 72%, #20242A), var(--paint)); }
.squeegee-grip { left: 40px; top: -9px; width: 74px; height: 17px; border-radius: 9px 9px 4px 4px; background: var(--celebration-color); box-shadow: inset 0 3px rgb(255 255 255 / 28%); }
.squeegee-grip.is-right { left: auto; right: 40px; background: var(--celebration-accent); }
.paste { position: absolute; left: 0; right: 0; top: 33px; height: 26px; overflow: clip; transform-origin: 50% 0; }
.paste-wave { position: absolute; left: 0; top: 0; width: calc(100% + 112px); will-change: transform; }

.stamp { position: absolute; }
.stamp-ring { position: absolute; inset: -3px; border: 2px solid var(--paint); border-radius: 999px; opacity: 0; }
.stamp-spark { position: absolute; left: calc(50% - 4px); top: calc(50% - 4px); width: 8px; height: 8px; background: var(--paint); opacity: 0; clip-path: polygon(50% 0, 62% 38%, 100% 50%, 62% 62%, 50% 100%, 38% 62%, 0 50%, 38% 38%); }
.stamp-spark:nth-child(odd) { width: 6px; height: 6px; border-radius: 50%; clip-path: none; }

.particle { position: absolute; left: -7px; top: -7px; width: 14px; height: 14px; opacity: 0; }
.particle.is-petal { background: color-mix(in srgb, var(--particle) 62%, #fff); border-radius: 90% 12% 90% 40%; }
.particle.is-leaf { background: color-mix(in srgb, var(--particle) 82%, #fff); border-radius: 0 92% 0 92%; }
.particle.is-bubble { border: 1.5px solid color-mix(in srgb, var(--particle) 70%, #fff); border-radius: 50%; background: radial-gradient(circle at 32% 30%, rgb(255 255 255 / 95%) 0 14%, color-mix(in srgb, var(--particle) 14%, transparent) 16%); }
.particle.is-bead { width: 10px; height: 10px; border-radius: 50%; background: radial-gradient(circle at 34% 30%, #fff 0 12%, #C6D0D6 30%, #87939C); }

.soda-cursor { position: absolute; left: 0; top: 0; width: 34px; height: 42px; will-change: transform; }
.cursor-pose { opacity: 0; transform-origin: 14px 22px; will-change: transform; }
.cursor-poke { transform-origin: 14px 34px; }
.cursor-pointer { width: 34px; height: 43px; }
.cursor-tag { position: absolute; top: 34px; left: 27px; padding: 3px 9px; border-radius: 5px 12px 12px; background: var(--cursor-color); color: var(--cursor-ink); font-size: 11px; font-weight: 600; line-height: 16px; white-space: nowrap; transform-origin: top left; }
.cursor-bubble { position: absolute; left: 20px; bottom: 50px; width: max-content; max-width: 220px; padding: 8px 13px; border-radius: 16px 16px 16px 4px; background: var(--surface-raised); color: var(--text-default); border: 1px solid var(--border-neutral-l2); box-shadow: 0 4px 14px rgb(20 20 30 / 8%); font-size: 12px; line-height: 20px; opacity: 0; transform-origin: 0 100%; }
.cursor-bubble.is-below { top: 62px; bottom: auto; border-radius: 4px 16px 16px; transform-origin: 0 0; }
.cursor-bubble.is-left { left: auto; right: 14px; border-radius: 16px 16px 4px; }
.painting-caption { position: absolute; bottom: 92px; translate: -50% 0; display: grid; justify-items: center; gap: 9px; padding: 11px 22px 12px; opacity: 0; border: 1px solid var(--border-neutral-l2); border-radius: 18px; background: var(--surface-raised); color: var(--text-default); box-shadow: 0 8px 26px rgb(20 20 30 / 9%); font-size: 13px; line-height: 20px; white-space: nowrap; }
.caption-steps { display: grid; justify-items: center; overflow: clip; }
.caption-step { grid-area: 1 / 1; opacity: 0; }
.caption-dots { display: flex; gap: 5px; }
.caption-dot { width: 30px; height: 4px; overflow: clip; border-radius: 2px; background: color-mix(in srgb, var(--celebration-color) 18%, transparent); }
.caption-dot i { display: block; height: 100%; border-radius: inherit; background: var(--celebration-color); transform: scaleX(0); transform-origin: left; }
.caption-dot:last-child i { background: var(--celebration-accent); }
.skin-skip { position: absolute; right: 24px; bottom: 32px; display: flex; align-items: center; gap: 12px; padding: 8px 12px; border: 1px solid var(--border-neutral-l2); border-radius: 999px; background: var(--surface-raised); color: var(--text-secondary); font: inherit; font-size: 12px; cursor: pointer; pointer-events: auto; }
.skin-skip kbd { font: inherit; opacity: .6; }
.skin-result { position: fixed; inset: 0; width: min(420px, calc(100vw - 40px)); max-height: calc(100vh - 40px); margin: auto; padding: 30px 36px 24px; overflow: auto; border: 1px solid var(--border-neutral-l2); border-radius: 30px; background: var(--surface-raised); color: var(--text-default); text-align: center; pointer-events: auto; }
.skin-result[open] { animation: skin-card-enter 320ms cubic-bezier(.22, 1, .36, 1) both; }
.skin-result[open] > :is(.skin-art, .returning-art) { animation: skin-art-enter 560ms cubic-bezier(.16, 1, .3, 1) both; }
.skin-result[open] > :is(.unlock-eyebrow, h2, .unlocked-skin-name) { animation: skin-copy-enter 380ms 70ms cubic-bezier(.22, 1, .36, 1) both; }
.skin-result[open] > p { animation: skin-copy-enter 380ms 120ms cubic-bezier(.22, 1, .36, 1) both; }
.skin-result[open] > .skin-result-actions { animation: skin-copy-enter 380ms 170ms cubic-bezier(.22, 1, .36, 1) both; }
.skin-result[open] .returning-cursor { animation: skin-cursor-cheer 640ms calc(140ms + var(--i) * 60ms) cubic-bezier(.3, 0, .3, 1) both; }
.skin-result[open] .art-orbit { animation: skin-orbit-settle 700ms 100ms cubic-bezier(.16, 1, .3, 1) both; }
.skin-result[open] .orbit-two { animation-delay: 160ms; }
.skin-result[open] .orbit-three { animation-delay: 220ms; }
.skin-result.is-returning { width: min(360px, calc(100vw - 40px)); padding: 26px 30px 24px; }
.returning-art { display: flex; justify-content: center; gap: 8px; height: 62px; margin: 0 auto 12px; padding-top: 16px; }
.returning-cursor { width: 32px; height: 40px; transform-origin: 50% 100%; }
.skin-result::backdrop { background: rgb(28 27 31 / 24%); }
.skin-result-backdrop { position: absolute; inset: 0; background: rgb(28 27 31 / 24%); pointer-events: auto; }
.skin-result.is-fallback { z-index: 1; }
.skin-art { position: relative; display: grid; place-items: center; width: 154px; height: 140px; margin: 0 auto 16px; border-radius: 50%; background: var(--skin-selection); }
.art-orbit { position: absolute; width: 7px; height: 7px; border-radius: 50%; background: var(--brand-accent); }
.orbit-one { left: 7px; top: 34px; }.orbit-two { right: 7px; bottom: 28px; width: 11px; height: 11px; background: var(--bg-brand); opacity: .5; }.orbit-three { left: 28px; bottom: 8px; width: 5px; height: 5px; }
.unlock-eyebrow { font-size: 10px; font-weight: 600; letter-spacing: .18em; color: var(--text-secondary); }
.skin-result h2 { margin: 10px 0 8px; font-size: 21px; font-weight: 600; line-height: 1.5; letter-spacing: -.03em; }
.unlocked-skin-name { color: var(--interaction-ink, var(--bg-brand)); font-size: 15px; font-weight: 600; letter-spacing: .05em; }
.skin-result p { margin: 12px auto 26px; color: var(--text-secondary); font-size: 13px; line-height: 1.8; text-wrap: balance; }
.skin-result-actions { display: grid; gap: 8px; }
.skin-result-actions button { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 42px; padding: 9px 16px; border: 0; border-radius: 14px; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; transition: background-color 160ms, transform 240ms cubic-bezier(.22, 1, .36, 1); }
.skin-result-actions button:active { transform: scale(.97); }
.skin-keep { color: var(--text-onbrand); background: var(--bg-brand); }
.skin-keep:hover { background: var(--bg-brand-hover); }
.skin-keep span { font-size: 20px; line-height: 16px; }
@keyframes skin-card-enter { from { opacity: 0; transform: translateY(14px) scale(.96); } to { opacity: 1; transform: none; } }
@keyframes skin-art-enter { from { opacity: 0; transform: translateY(8px) rotate(-7deg) scale(.86); } to { opacity: 1; transform: none; } }
@keyframes skin-copy-enter { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
@keyframes skin-cursor-cheer { from { opacity: 0; transform: translateY(14px) scale(.7); } 30% { opacity: 1; transform: translateY(-15px) scale(.95, 1.08); } 58% { transform: translateY(0) scale(1.1, .88); } 78% { transform: translateY(-5px); } to { opacity: 1; transform: none; } }
@keyframes skin-orbit-settle { from { translate: 0 5px; scale: .2; } to { translate: 0 0; scale: 1; } }
@media (max-height: 680px) { .skin-result { padding-top: 22px; padding-bottom: 18px; }.skin-art { width: 130px; height: 118px; margin-bottom: 10px; }.skin-art svg { width: 100px; height: 100px; } }
</style>

<style>
/* The old workspace is captured once and stays still. Each new panel is live
   above it, and only transforms move while the crew is at work. */
html.skin-renovating { view-transition-name: none; }
html.skin-capturing .app-shell { view-transition-name: mason-before; }
html.skin-renovating .sidebar-toggle { view-transition-name: mason-toggle; }
html.skin-renovating:not(.skin-capturing) .app-header { view-transition-name: mason-header; }
html.skin-renovating:not(.skin-capturing) .sidebar-shell { view-transition-name: mason-sidebar; }
html.skin-renovating:not(.skin-capturing) .app-preview { view-transition-name: mason-stage; }
html.skin-renovating:not(.skin-capturing) .skin-celebration { view-transition-name: mason-crew; }
html.skin-renovating .app-shell * { transition: none !important; }
/* Snapshots cover the page: catch clicks here rather than in the UI below. */
html.skin-renovating::view-transition { pointer-events: auto; }
html.skin-renovating::view-transition-group(*) { animation: mason-reveal-hold 9s linear; }
html.skin-renovating::view-transition-old(*), html.skin-renovating::view-transition-new(*) { animation: none; mix-blend-mode: normal; }
html.skin-renovating::view-transition-group(mason-before) { z-index: 0; }
html.skin-renovating::view-transition-group(mason-stage) { z-index: 1; }
html.skin-renovating::view-transition-group(mason-toggle), html.skin-renovating::view-transition-group(mason-header), html.skin-renovating::view-transition-group(mason-sidebar) { z-index: 2; }
html.skin-renovating::view-transition-group(mason-chip-0), html.skin-renovating::view-transition-group(mason-chip-1) { z-index: 3; }
html.skin-renovating::view-transition-group(mason-crew) { z-index: 4; }
@keyframes mason-reveal-hold { from { visibility: visible; } to { visibility: visible; } }
</style>
