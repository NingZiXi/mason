<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, toRaw, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfigStore } from '../stores/config';
import type { JigPrintSide } from '../lib/component-relief';
import type { PadPolygon } from '../lib/gerber/pads';
import { rgbaToGray, type GrayImage, type Quad, type StencilPhotoInput, type StencilPhotoResult } from '../lib/stencil-align';
import {
  assessAutoPlacement, boardPointInPhoto, calibrationSeed, flipPhotoPlacement, photoCalibrationMap,
  placePhotoCenter, placementFitsPhoto, resolvePhotoPlans, rotatePhotoPlacement,
} from '../lib/stencil-align/calibration';
import type { CalibrationError, CalibrationReply } from '../lib/stencil-align/calibration.worker';
import type { Vec2 } from '../lib/stencil-align/homography';
import { boardOutlineForPlacement, emptyPlacementPlans, STENCIL_SIDES, type BoardPlacement, type StencilPlacementPlans } from '../lib/stencil-placement';

const props = defineProps<{ modelValue: boolean; sharedSheet?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
const store = useConfigStore();
const { t } = useI18n();
const c = computed(() => store.config);
const MAX_PHOTO_DIM = 3000;
const FINE_STEP = .1;

const fileInput = ref<HTMLInputElement | null>(null);
const svg = ref<SVGSVGElement | null>(null);
const photoUrl = ref<string | null>(null);
const photo = shallowRef<GrayImage | null>(null);
const quad = shallowRef<Quad | null>(null);
const result = shallowRef<StencilPhotoResult | null>(null);
const selection = ref<Record<JigPrintSide, number | null>>({ top: null, bottom: null });
const manualConfirmed = ref<StencilPlacementPlans>(emptyPlacementPlans());
const editor = shallowRef<{ side: JigPrintSide; placement: BoardPlacement } | null>(null);
const error = ref<CalibrationError | 'load' | 'corners' | null>(null);
const busy = ref(false);
const contextChanged = ref(false);
const cornersNeedConfirmation = ref(false);
const sheet = computed(() => ({ x: c.value.stencilSizeX, y: c.value.stencilSizeY }));
const map = computed(() => quad.value ? photoCalibrationMap(quad.value, sheet.value.x, sheet.value.y) : null);
let operation = 0;
let worker: Worker | null = null;

type Drag = { id: number; corner: number } | { id: number; side: JigPrintSide; delta: Vec2 };
const dragging = shallowRef<Drag | null>(null);
function cancelOperation() {
  operation++;
  worker?.terminate();
  worker = null;
  busy.value = false;
  dragging.value = null;
}
function forgetFit() {
  result.value = null;
  selection.value = { top: null, bottom: null };
  manualConfirmed.value = emptyPlacementPlans();
  editor.value = null;
}
function revokePhoto() {
  if (photoUrl.value) URL.revokeObjectURL(photoUrl.value);
  photoUrl.value = null;
}
function clearSession() {
  cancelOperation();
  revokePhoto();
  forgetFit();
  photo.value = null;
  quad.value = null;
  error.value = null;
  contextChanged.value = false;
  cornersNeedConfirmation.value = false;
}
function close() { clearSession(); emit('update:modelValue', false); }
onBeforeUnmount(clearSession);
watch(() => props.modelValue, open => { if (!open) clearSession(); }, { flush: 'sync' });
// Both review revisions change on import even when the file has the same name.
// Array identities also catch a change to the selected panel variant or pads.
watch(() => [store.outlineReviewRevision, store.stencilSizeReviewRevision, store.gerberImporting,
  c.value.pcbOutlinePoints, c.value.stencilPadsTop, c.value.stencilPadsBottom, props.sharedSheet], () => {
  if (!props.modelValue) return;
  const hadWork = !!photo.value || busy.value || contextChanged.value;
  clearSession();
  contextChanged.value = hadWork;
});
const canOperate = () => props.modelValue && !store.gerberImporting;

async function loadFile(file: File) {
  clearSession();
  if (!canOperate()) return;
  const token = operation;
  busy.value = true;
  try {
    // EXIF orientation applies to both analysis and display.
    const bitmap = await createImageBitmap(file);
    try {
      if (token !== operation || !canOperate()) return;
      const scale = Math.min(1, MAX_PHOTO_DIM / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Could not decode stencil photo');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const gray = rgbaToGray(ctx.getImageData(0, 0, w, h).data, w, h);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .92));
      if (token !== operation || !canOperate()) return;
      if (!blob) throw new Error('Could not display stencil photo');
      photoUrl.value = URL.createObjectURL(blob);
      photo.value = gray;
    } finally { bitmap.close(); }
  } catch {
    if (token === operation) { error.value = 'load'; busy.value = false; }
    return;
  }
  detect();
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void loadFile(file);
}

const outline = computed(() => boardOutlineForPlacement(c.value));
const boardSize = computed(() => {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of outline.value) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return { width: maxX - minX, height: maxY - minY };
});
function padsFor(side: JigPrintSide): readonly PadPolygon[] {
  return side === 'top' ? c.value.stencilPadsTop : c.value.stencilPadsBottom;
}

function detect(corners?: Quad) {
  const image = photo.value;
  if (!image || !canOperate()) return;
  cancelOperation();
  forgetFit();
  if (corners && !photoCalibrationMap(corners, sheet.value.x, sheet.value.y)) {
    error.value = 'corners';
    cornersNeedConfirmation.value = true;
    return;
  }
  busy.value = true;
  error.value = null;
  const token = operation;
  const onResult = ({ quad: detected, result: found, error: detectionError }: CalibrationReply) => {
    if (token !== operation || !canOperate()) return;
    worker?.terminate();
    worker = null;
    const mx = image.width * .15, my = image.height * .15;
    quad.value = detected ?? [[mx, my], [image.width - mx, my], [image.width - mx, image.height - my], [mx, image.height - my]];
    result.value = found;
    error.value = detectionError;
    cornersNeedConfirmation.value = !detected;
    selection.value = { top: found?.top.length ? 0 : null, bottom: found?.bottom.length ? 0 : null };
    busy.value = false;
  };
  try {
    worker = new Worker(new URL('../lib/stencil-align/calibration.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<CalibrationReply>) => onResult(event.data);
    worker.onerror = () => onResult({ quad: corners ?? null, result: null, error: 'analysis' });
    worker.onmessageerror = () => onResult({ quad: corners ?? null, result: null, error: 'analysis' });
    // No reactive objects are sent. The image stays available for corner corrections.
    worker.postMessage({ image, stencilSizeX: sheet.value.x, stencilSizeY: sheet.value.y,
      topPads: toRaw(padsFor('top')), bottomPads: toRaw(padsFor('bottom')),
      boardWidth: boardSize.value.width, boardHeight: boardSize.value.height, quad: corners,
    } satisfies StencilPhotoInput);
  } catch { onResult({ quad: corners ?? null, result: null, error: 'analysis' }); }
}

const cornersReady = computed(() => !!map.value && !(dragging.value && 'corner' in dragging.value)
  && error.value !== 'stencilNotFound' && error.value !== 'corners');
function confirmCorners() {
  if (!quad.value || !map.value) return;
  cornersNeedConfirmation.value = false;
  detect(quad.value);
}

function svgPoint(event: PointerEvent): Vec2 | null {
  const matrix = svg.value?.getScreenCTM();
  if (!matrix) return null;
  const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  return [p.x, p.y];
}
function startCornerDrag(index: number, event: PointerEvent) {
  if (busy.value || dragging.value || event.button !== 0) return;
  dragging.value = { id: event.pointerId, corner: index };
  (event.currentTarget as Element).setPointerCapture(event.pointerId);
}
function startBoardDrag(side: JigPrintSide, event: PointerEvent) {
  if (busy.value || dragging.value || event.button !== 0 || editor.value?.side !== side || !map.value) return;
  const px = svgPoint(event);
  if (!px) return;
  const [x, y] = map.value.photoToSheet(px);
  const [cx, cy] = boardPointInPhoto(editor.value.placement, side, [0, 0]);
  dragging.value = { id: event.pointerId, side, delta: [cx - x, cy - y] };
  (event.currentTarget as Element).setPointerCapture(event.pointerId);
}
function updateDraft(center: Vec2) {
  if (!editor.value || !center.every(Number.isFinite)) return;
  editor.value = { ...editor.value, placement: placePhotoCenter(editor.value.placement, center) };
}
function moveDrag(event: PointerEvent) {
  const drag = dragging.value;
  if (!drag || drag.id !== event.pointerId || !quad.value || !photo.value) return;
  const p = svgPoint(event);
  if (!p) return;
  if ('corner' in drag) {
    const next = [...quad.value] as Quad;
    next[drag.corner] = [Math.max(0, Math.min(photo.value.width, p[0])), Math.max(0, Math.min(photo.value.height, p[1]))];
    quad.value = next;
  } else if (map.value) {
    const [x, y] = map.value.photoToSheet(p);
    updateDraft([x + drag.delta[0], y + drag.delta[1]]);
  }
}
function endDrag(event: PointerEvent) {
  const drag = dragging.value;
  if (!drag || drag.id !== event.pointerId || !quad.value) return;
  dragging.value = null;
  if ('corner' in drag) detect(quad.value);
}

const handleRadius = computed(() => photo.value ? Math.max(photo.value.width, photo.value.height) / 110 : 10);
const layers = computed(() => STENCIL_SIDES.map(side => {
  const pads = padsFor(side).filter(pad => pad.polarity === 'D');
  const parts = pads.flatMap(pad => pad.parts.filter(part => part.polarity === 'D' && part.points.length >= 3));
  const centers = pads.map(pad => [pad.cx, pad.cy] as const);
  const items = (result.value?.[side] ?? []).map((instance, index) => ({ index, instance, ...assessAutoPlacement(instance, side, centers) }));
  return { side, parts, items };
}));
function selectedFor(side: JigPrintSide) {
  return layers.value[side === 'top' ? 0 : 1].items.find(item => item.index === selection.value[side]);
}
function chooseCopy(side: JigPrintSide, index: number) {
  if (editor.value?.side === side) editor.value = null;
  manualConfirmed.value[side] = null;
  selection.value[side] = selection.value[side] === index ? null : index;
}
function fits(placement: BoardPlacement, side: JigPrintSide) {
  return placementFitsPhoto(placement, side, outline.value, sheet.value.x, sheet.value.y);
}
const canCalibrate = computed(() => canOperate() && !busy.value && cornersReady.value && !cornersNeedConfirmation.value);
const updates = computed<StencilPlacementPlans>(() => {
  if (!canCalibrate.value || dragging.value) return emptyPlacementPlans();
  const eligible = (side: JigPrintSide) => {
    if (editor.value?.side === side) return null;
    const manual = manualConfirmed.value[side];
    if (manual && fits(manual, side)) return manual;
    const auto = selectedFor(side);
    return auto && !auto.requiresCalibration && fits(auto.placement, side) ? auto.placement : null;
  };
  return { top: eligible('top'), bottom: eligible('bottom') };
});
const existing = (side: JigPrintSide) => props.sharedSheet ? c.value.stencilPlacements[side] : null;
function status(side: JigPrintSide) {
  if (editor.value?.side === side) return 'statusCalibrate';
  if (manualConfirmed.value[side]) return 'statusManual';
  if (updates.value[side]) return 'statusPhotoMatch';
  if (existing(side)) return 'statusPhotoSaved';
  return 'statusCalibrate';
}

function startManual(side: JigPrintSide) {
  if (!canCalibrate.value || dragging.value) return;
  const other = side === 'top' ? 'bottom' : 'top';
  const peer = updates.value[other] ?? selectedFor(other)?.placement ?? existing(other);
  const seed = calibrationSeed(peer, sheet.value.x, sheet.value.y, boardSize.value.width, boardSize.value.height);
  editor.value = { side, placement: manualConfirmed.value[side] ?? selectedFor(side)?.placement ?? existing(side) ?? seed };
}
const draftFits = computed(() => !!editor.value && fits(editor.value.placement, editor.value.side));
function moveBy(dx: number, dy: number) {
  if (!editor.value) return;
  const [x, y] = boardPointInPhoto(editor.value.placement, editor.value.side, [0, 0]);
  updateDraft([x + dx, y + dy]);
}
function changeOrientation(transform: (p: BoardPlacement) => BoardPlacement) {
  if (!editor.value) return;
  editor.value = { ...editor.value, placement: transform(editor.value.placement) };
}
function draftKey(event: KeyboardEvent) {
  const amount = event.shiftKey ? 1 : FINE_STEP;
  const directions: Partial<Record<string, Vec2>> = { ArrowLeft: [-amount, 0], ArrowRight: [amount, 0], ArrowUp: [0, amount], ArrowDown: [0, -amount] };
  const move = directions[event.key];
  if (!move || !editor.value) return;
  event.preventDefault();
  moveBy(...move);
}
function confirmManual() {
  if (!editor.value || !draftFits.value || !canCalibrate.value || dragging.value) return;
  manualConfirmed.value[editor.value.side] = editor.value.placement;
  selection.value[editor.value.side] = null;
  editor.value = null;
}

const overlays = computed(() => {
  const project = map.value?.sheetToPhoto;
  if (!project || !cornersReady.value || cornersNeedConfirmation.value) return [];
  return layers.value.flatMap(({ side, parts, items }) => {
    const draft = editor.value?.side === side ? editor.value.placement : null;
    const confirmed = manualConfirmed.value[side];
    const saved = existing(side);
    const sources = draft || confirmed ? [{ key: 'manual', placement: (draft ?? confirmed)!, selected: true, draggable: !!draft }]
      : items.length ? items.map(item => ({ key: String(item.index), placement: item.placement,
        selected: item.index === selection.value[side], draggable: false }))
      : saved ? [{ key: 'saved', placement: saved, selected: true, draggable: false }] : [];
    return sources.map(({ key, placement, selected, draggable }) => {
      const ring = (points: ReadonlyArray<readonly [number, number]>) => 'M' + points.map(point => {
        const [x, y] = project(boardPointInPhoto(placement, side, point));
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join('L') + 'Z';
      return { key: `${side}-${key}`, side, selected, draggable, outline: ring(outline.value),
        pads: parts.map(part => ring(part.points) + (part.holes?.map(ring).join('') ?? '')).join('') };
    });
  });
});
const scaleWarning = computed(() => {
  const found = result.value;
  if (!found) return null;
  const reference = [...found.top, ...found.bottom].filter(i => i.inliers >= 8).sort((a, b) => b.inliers - a.inliers)[0];
  if (!reference || Math.abs(reference.scale - 1) <= .03) return null;
  return { x: (sheet.value.x / reference.scale).toFixed(0), y: (sheet.value.y / reference.scale).toFixed(0) };
});
const canApply = computed(() => canCalibrate.value && !editor.value && !!(updates.value.top || updates.value.bottom));
function apply() {
  if (!canApply.value) return;
  const changes = updates.value;
  const plans = resolvePhotoPlans(c.value.stencilPlacements, changes);
  if (!plans) return;
  store.setStencilPlacements(plans);
  const side = c.value.jigPrintSide;
  if (!plans[side]) c.value.jigPrintSide = changes.top ? 'top' : 'bottom';
  close();
}
const signed = (v: number) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
</script>

<template>
  <el-dialog :model-value="modelValue" :title="t('placement.dialogTitle')" class="stencil-photo-dialog"
    width="960px" append-to-body align-center :close-on-click-modal="false" :z-index="3200"
    @update:model-value="(value: boolean) => value || close()">
    <div class="photo-align">
      <p class="intro">{{ t('placement.dialogIntro') }}</p>
      <input ref="fileInput" type="file" accept="image/*" hidden @change="onFileChange" />

      <template v-if="!photoUrl">
        <button type="button" class="photo-drop" :disabled="busy || store.gerberImporting" @click="fileInput?.click()">
          <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
            <path d="M3.5 7.5h3.5l1.8-2.5h6.4l1.8 2.5h3.5v11h-17z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
            <circle cx="12" cy="13" r="3.3" fill="none" stroke="currentColor" stroke-width="1.4" />
          </svg>
          <span>{{ t(busy ? 'placement.detecting' : 'placement.choosePhoto') }}</span>
        </button>
        <p v-if="contextChanged" class="result-warning" role="status">{{ t('placement.photoContextChanged') }}</p>
        <p v-if="error" class="result-error" role="alert">{{ t(`placement.errors.${error}`) }}</p>
      </template>

      <div v-else class="workspace">
        <div class="photo-frame" :class="{ busy }">
          <svg v-if="photo" ref="svg" :viewBox="`0 0 ${photo.width} ${photo.height}`" class="photo-svg"
            @pointermove="moveDrag" @pointerup="endDrag" @pointercancel="endDrag" @lostpointercapture="endDrag">
            <image :href="photoUrl" x="0" y="0" :width="photo.width" :height="photo.height" />
            <g v-for="o in overlays" :key="o.key" class="copy-overlay" :class="[o.side, { selected: o.selected, draggable: o.draggable }]">
              <path :d="o.outline" class="copy-outline" @pointerdown="startBoardDrag(o.side, $event)" />
              <path :d="o.pads" class="copy-pads" />
            </g>
            <g v-if="quad" class="sheet-quad">
              <path :d="`M${quad.map(p => p.join(',')).join('L')}Z`" />
              <circle v-for="(p, i) in quad" :key="i" :cx="p[0]" :cy="p[1]" :r="handleRadius" class="corner-handle"
                :aria-label="t('placement.cornerHandle', { n: i + 1 })" @pointerdown="startCornerDrag(i, $event)" />
            </g>
          </svg>
          <div v-if="busy" class="busy-overlay" aria-live="polite">{{ t('placement.detecting') }}</div>
        </div>

        <aside class="results" :aria-busy="busy">
          <div class="photo-reference">
            <p class="sheet-size">{{ t('placement.sheetSize', { x: sheet.x, y: sheet.y }) }}</p>
            <p class="corners-hint">{{ t('placement.cornersHint') }}</p>
            <p v-if="error" class="result-error" role="status">{{ t(`placement.errors.${error}`) }}</p>
            <p v-if="scaleWarning" class="result-warning">{{ t('placement.scaleWarning', scaleWarning) }}</p>
            <button v-if="cornersNeedConfirmation" type="button" class="secondary" :disabled="busy || !map || !!dragging"
              @click="confirmCorners">{{ t('placement.confirmCorners') }}</button>
          </div>

          <section v-for="group in layers" :key="group.side" class="side-results" :class="group.side">
            <div class="side-heading">
              <h3>{{ t(`placement.${group.side}Copies`) }}</h3>
              <span class="photo-status" :class="{ ready: status(group.side) !== 'statusCalibrate' }">
                {{ t(`placement.${status(group.side)}`) }}
              </span>
            </div>
            <p v-if="!group.parts.length" class="none">{{ t('placement.noLayer') }}</p>
            <p v-else-if="result && !group.items.length && !updates[group.side] && editor?.side !== group.side" class="none">
              {{ t('placement.notFound') }}
            </p>
            <button v-for="item in group.items" :key="item.index" type="button" class="copy-choice"
              :class="{ active: selection[group.side] === item.index }" :aria-pressed="selection[group.side] === item.index"
              :disabled="busy || !!dragging" @click="chooseCopy(group.side, item.index)">
              <strong>{{ t('placement.copy', { n: item.index + 1 }) }}</strong>
              <span>{{ t('placement.copyDetail', { matched: item.instance.inliers, total: item.instance.total,
                x: signed(item.placement.x), y: signed(item.placement.y), angle: item.placement.quarter * 90 }) }}</span>
              <span v-if="item.requiresCalibration" class="flip">
                {{ t('placement.photoMatchReview', { mm: item.maxDisplacement.toFixed(2) }) }}
              </span>
              <span v-else-if="!fits(item.placement, group.side)" class="flip">{{ t('placement.photoOutside') }}</span>
              <span v-if="item.placement.stencilFlipped" class="flip">{{ t('placement.flipNote') }}</span>
            </button>

            <div v-if="editor?.side === group.side" class="manual-editor" @keydown="draftKey">
              <p>{{ t(group.parts.length ? 'placement.manualPhotoHint' : 'placement.manualPhotoNoPads') }}</p>
              <div class="manual-controls">
                <button type="button" class="secondary" @click="changeOrientation(rotatePhotoPlacement)">{{ t('placement.rotatePhoto') }}</button>
                <button type="button" class="secondary" :aria-pressed="!!editor.placement.stencilFlipped"
                  @click="changeOrientation(flipPhotoPlacement)">{{ t('placement.flipPhoto') }}</button>
              </div>
              <div class="manual-nudge" role="group" :aria-label="t('placement.nudgePhoto')">
                <button type="button" class="secondary" :aria-label="t('placement.photoMoveLeft')" @click="moveBy(-FINE_STEP, 0)">←</button>
                <button type="button" class="secondary" :aria-label="t('placement.photoMoveUp')" @click="moveBy(0, FINE_STEP)">↑</button>
                <button type="button" class="secondary" :aria-label="t('placement.photoMoveDown')" @click="moveBy(0, -FINE_STEP)">↓</button>
                <button type="button" class="secondary" :aria-label="t('placement.photoMoveRight')" @click="moveBy(FINE_STEP, 0)">→</button>
              </div>
              <p v-if="editor.placement.stencilFlipped" class="result-warning">{{ t('placement.flipNote') }}</p>
              <p v-if="!draftFits" class="result-warning">{{ t('placement.photoOutside') }}</p>
              <div class="manual-actions">
                <button type="button" class="secondary" @click="editor = null">{{ t('placement.cancel') }}</button>
                <button type="button" class="secondary confirm" :disabled="!draftFits || !!dragging" @click="confirmManual">
                  {{ t('placement.confirmPhotoSide') }}
                </button>
              </div>
            </div>
            <button v-else type="button" class="secondary manual-open" :disabled="!canCalibrate || !!editor || !!dragging"
              @click="startManual(group.side)">{{ t('placement.calibratePhotoSide') }}</button>
          </section>

          <button type="button" class="secondary" :disabled="busy" @click="fileInput?.click()">{{ t('placement.replacePhoto') }}</button>
        </aside>
      </div>
    </div>
    <template #footer>
      <div class="dialog-actions">
        <el-button @click="close">{{ t('placement.cancel') }}</el-button>
        <el-button type="primary" :disabled="!canApply" @click="apply">{{ t('placement.apply') }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.photo-align { color: var(--text-default); }
.intro { margin: 0 0 12px; color: var(--text-secondary); font-size: 12px; line-height: 1.6; }
.photo-drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 220px; border: 1.5px dashed var(--surface-line); border-radius: var(--radius-control); background: var(--surface-well); color: var(--text-secondary); font: inherit; cursor: pointer; }
.photo-drop:hover { border-color: var(--interaction-ink); color: var(--interaction-ink); }
.workspace { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 16px; }
@media (max-width: 760px) { .workspace { grid-template-columns: 1fr; } }
.photo-frame { position: relative; min-height: 0; border-radius: var(--radius-control); overflow: hidden; background: var(--surface-well); }
.photo-svg { display: block; width: 100%; max-height: 62dvh; touch-action: none; }
.photo-frame.busy .photo-svg { opacity: .6; }
.busy-overlay { position: absolute; inset: auto 0 0; padding: 8px; background: rgba(0, 0, 0, .55); color: #fff; font-size: 12px; text-align: center; }
.sheet-quad path { fill: none; stroke: #2fd16b; vector-effect: non-scaling-stroke; stroke-width: 2px; }
.corner-handle { fill: rgba(47, 209, 107, .35); stroke: #2fd16b; stroke-width: 2px; vector-effect: non-scaling-stroke; cursor: grab; }
.corner-handle:active { cursor: grabbing; }
.copy-overlay path { fill: none; vector-effect: non-scaling-stroke; }
.copy-overlay .copy-outline { stroke-width: 2px; stroke-dasharray: 6 4; opacity: .7; }
.copy-overlay .copy-pads { stroke-width: 1.2px; opacity: .55; }
.copy-overlay.selected .copy-outline { opacity: 1; stroke-dasharray: none; }
.copy-overlay.selected .copy-pads { opacity: 1; }
.copy-overlay.top path { stroke: #ff4d4f; }
.copy-overlay.bottom path { stroke: #2ec5f2; }
.results { display: flex; flex-direction: column; gap: 10px; min-width: 0; font-size: 12px; }
.results p { margin: 0; line-height: 1.55; }
.sheet-size { font-weight: 600; }
.corners-hint { color: var(--text-secondary); }
.result-error { color: var(--el-color-danger, #d64545); }
.result-warning { color: var(--el-color-warning, #b7791f); }
.side-results { display: flex; flex-direction: column; gap: 6px; }
.side-results h3 { display: flex; align-items: center; gap: 6px; margin: 4px 0 0; font-size: 12px; font-weight: 600; }
.side-results h3::before { content: ''; width: 10px; height: 3px; border-radius: 2px; background: currentColor; }
.side-results.top h3::before { background: #ff4d4f; }
.side-results.bottom h3::before { background: #2ec5f2; }
.none { color: var(--text-tertiary); }
.copy-choice { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 8px 10px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-raised); color: inherit; font: inherit; text-align: left; cursor: pointer; }
.copy-choice.active { border-color: var(--interaction-ink); box-shadow: 0 0 0 1px var(--interaction-ink) inset; }
.copy-choice span { color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.copy-choice .flip { color: var(--el-color-warning, #b7791f); }
.secondary { align-self: flex-start; padding: 6px 10px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: transparent; color: var(--text-default); font: inherit; cursor: pointer; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.photo-reference { display: grid; gap: 5px; }
.side-results { padding: 10px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); }
.side-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px; }
.side-heading h3 { margin: 0; }
.photo-status { padding: 2px 6px; border-radius: var(--radius-full); background: var(--surface-well); color: var(--text-warning, #a05c06); font-size: 11px; }
.photo-status.ready { color: var(--text-brand); }
.copy-overlay .copy-pads { pointer-events: none; }
.copy-overlay.draggable .copy-outline { fill: rgba(255, 255, 255, .12); cursor: grab; }
.copy-overlay.draggable .copy-outline:active { cursor: grabbing; }
.manual-editor { display: grid; gap: 6px; color: var(--text-secondary); }
.manual-controls, .manual-nudge, .manual-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; }
.manual-actions { justify-content: flex-end; }
.manual-nudge .secondary { min-width: 36px; }
.secondary { transition: border-color .16s ease, background-color .16s ease; }
.secondary:hover:enabled { border-color: var(--interaction-ink); background: var(--surface-well); }
.secondary[aria-pressed="true"], .secondary.confirm { border-color: var(--interaction-ink); color: var(--text-brand); }
.secondary:disabled, .copy-choice:disabled { cursor: default; opacity: .6; }
</style>

<style>
.stencil-photo-dialog.el-dialog { max-width: calc(100vw - 32px); max-height: calc(100dvh - 32px); padding: 24px; border: 1px solid var(--surface-line); border-radius: var(--radius-dialog); corner-shape: var(--corner-shape); box-shadow: var(--shadow-float); display: flex; flex-direction: column; }
.stencil-photo-dialog .el-dialog__body { min-height: 0; overflow-y: auto; padding: 0; }
.stencil-photo-dialog .el-dialog__footer { margin-top: 16px; padding: 0; }
</style>
