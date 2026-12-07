<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, toRaw, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfigStore } from '../stores/config';
import { useStencilPhotoStore, type StencilPhotoReference } from '../stores/stencil-photo';
import { useStencilPhotoDrop } from '../composables/useStencilPhotoDrop';
import { useStencilPhotoTransfer } from '../composables/useStencilPhotoTransfer';
import StencilPhotoTransferPanel from './StencilPhotoTransferPanel.vue';
import StencilPhotoOrientation from './StencilPhotoOrientation.vue';
import type { JigPrintSide } from '../lib/component-relief';
import type { PadPolygon } from '../lib/gerber/pads';
import { rgbaToGray, type GrayImage, type Quad, type StencilPhotoInput, type StencilPhotoResult } from '../lib/stencil-align';
import {
  assessAutoPlacement, boardPointInPhoto, calibrationSeed, photoCalibrationMap,
  placePhotoCenter, placementFitsPhoto, rotatePhotoPlacement,
} from '../lib/stencil-align/calibration';
import { padFeatures } from '../lib/stencil-align/match';
import { fitPhotoFacing, hasPhotoFacing, photoFacingApplication, suggestedPhotoFacing } from '../lib/stencil-align/photo-orientation';
import type { CalibrationError, CalibrationReply } from '../lib/stencil-align/calibration.worker';
import type { Vec2 } from '../lib/stencil-align/homography';
import { photoView, turnPhotoView } from '../lib/stencil-align/photo-view';
import { boardOutlineForPlacement, emptyPlacementPlans, isValidPlacement, stencilPlacementStatus, STENCIL_SIDES, type BoardPlacement, type QuarterTurn, type StencilPlacementPlans } from '../lib/stencil-placement';

const props = defineProps<{ modelValue: boolean; sharedSheet?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
const store = useConfigStore();
const photoStore = useStencilPhotoStore();
const { t, locale } = useI18n();
const c = computed(() => store.config);
const MAX_PHOTO_DIM = 3000;
const FINE_STEP = .05;
const canvasHintId = `${useId()}-photo-drag-hint`;

const fileInput = ref<HTMLInputElement | null>(null);
const photoDropTarget = ref<HTMLElement | null>(null);
const svg = ref<SVGSVGElement | null>(null);
const photoUrl = ref<string | null>(null);
type PhotoAsset = Pick<StencilPhotoReference, 'blob' | 'width' | 'height'>;
const photoAsset = shallowRef<PhotoAsset | null>(null);
const grayImage = shallowRef<GrayImage | null>(null);
const photoQuarter = ref<QuarterTurn>(0);
const photoFlipped = ref(false);
let orientationChosen = false;
const photoViewport = computed(() => photoAsset.value ? photoView(photoAsset.value.width, photoAsset.value.height, photoQuarter.value) : null);
const quad = shallowRef<Quad | null>(null);
const result = shallowRef<StencilPhotoResult | null>(null);
const selection = ref<Record<JigPrintSide, number | null>>({ top: null, bottom: null });
const manualEdits = ref([emptyPlacementPlans(), emptyPlacementPlans()]);
const manualConfirmed = computed(() => manualEdits.value[Number(photoFlipped.value)]);
type ManualEdit = { side: JigPrintSide; placement: BoardPlacement };
const editor = shallowRef<ManualEdit | null>(null);
const error = ref<CalibrationError | 'load' | 'corners' | 'dropImage' | 'phoneImage' | null>(null);
const errorMessage = computed(() => error.value === 'phoneImage' ? t('placement.phone.badPhoto') : t(`placement.errors.${error.value}`));
const busy = ref(false);
const contextChanged = ref(false);
const needsRescan = ref(false);
const cornersNeedConfirmation = ref(false);
const sheet = computed(() => ({ x: c.value.stencilSizeX, y: c.value.stencilSizeY }));
const map = computed(() => quad.value ? photoCalibrationMap(quad.value, sheet.value.x, sheet.value.y) : null);
let operation = 0;
let worker: Worker | null = null;

const phoneOpen = ref(false);
const phoneEntry = ref<HTMLButtonElement | null>(null);
const { available: phoneAvailable, state: phoneState, session: phoneSession, secondsRemaining: phoneSeconds,
  start: startPhone, stop: stopPhone } = useStencilPhotoTransfer({
  enabled: () => phoneOpen.value && props.modelValue && !store.gerberImporting,
  locale: () => locale.value,
  onPhoto: file => loadFile(file, true),
});
const phonePhase = computed(() => phoneState.value === 'needs_restart' || phoneState.value === 'no_lan'
  || phoneState.value === 'bad_photo' || phoneState.value === 'failed' ? 'error'
  : phoneState.value === 'expired' || phoneState.value === 'waiting' || phoneState.value === 'receiving' ? phoneState.value : 'starting');
function showPhoneTransfer() {
  if (!phoneAvailable || !canOperate() || busy.value || dragging.value) return;
  phoneOpen.value = true;
  void startPhone();
}
function closePhoneTransfer() {
  if (phoneOpen.value) phoneOpen.value = false;
  else stopPhone();
}
function backToPhoto() {
  closePhoneTransfer();
  void nextTick(() => phoneEntry.value?.focus({ preventScroll: true }));
}

type Drag = { id: number; corner: number; delta: Vec2; original: Quad }
  | { id: number; side: JigPrintSide; delta: Vec2; original: ManualEdit | null };
const dragging = shallowRef<Drag | null>(null);
let dragFrame = 0;
let pendingDragPoint: Vec2 | null = null;
function clearDragFrame() {
  if (dragFrame) cancelAnimationFrame(dragFrame);
  dragFrame = 0;
  pendingDragPoint = null;
}
function cancelOperation() {
  operation++;
  worker?.terminate();
  worker = null;
  busy.value = false;
  clearDragFrame();
  dragging.value = null;
}
function forgetFit() {
  result.value = null;
  selection.value = { top: null, bottom: null };
  manualEdits.value = [emptyPlacementPlans(), emptyPlacementPlans()];
  editor.value = null;
}
function revokePhoto() {
  if (photoUrl.value) URL.revokeObjectURL(photoUrl.value);
  photoUrl.value = null;
}
function setPhoto(asset: PhotoAsset) {
  revokePhoto();
  photoAsset.value = asset;
  photoUrl.value = URL.createObjectURL(asset.blob);
}
function resetWorkingPhoto() {
  revokePhoto();
  forgetFit();
  photoAsset.value = null;
  grayImage.value = null;
  photoQuarter.value = 0;
  photoFlipped.value = false;
  orientationChosen = false;
  quad.value = null;
  error.value = null;
  contextChanged.value = false;
  needsRescan.value = false;
  cornersNeedConfirmation.value = false;
}
function clearSession() {
  closePhoneTransfer();
  cancelOperation();
  resetWorkingPhoto();
}
function close() { clearSession(); emit('update:modelValue', false); }
onBeforeUnmount(clearSession);
const canOperate = () => props.modelValue && !store.gerberImporting;
function restoreReference() {
  const saved = photoStore.reference;
  if (!saved || !canOperate() || typeof window === 'undefined') return;
  clearSession();
  setPhoto(saved);
  quad.value = saved.quad.map(([x, y]) => [x, y]) as Quad;
  photoQuarter.value = saved.quarter;
  const preferred = [c.value.jigPrintSide, ...STENCIL_SIDES].find(side => saved.sides.includes(side)
    && isValidPlacement(c.value.stencilPlacements[side]));
  photoFlipped.value = preferred ? !!c.value.stencilPlacements[preferred]?.stencilFlipped : false;
  orientationChosen = preferred !== undefined;
  needsRescan.value = !photoStore.matchesSheet;
}
watch(() => props.modelValue, open => open ? restoreReference() : clearSession(), { immediate: true, flush: 'sync' });
watch([() => store.stencilPlacementSourceRevision, () => store.gerberImporting], ([revision, importing], [oldRevision]) => {
  if (!props.modelValue) return;
  if (revision === oldRevision && !importing) { restoreReference(); return; }
  const hadWork = !!photoAsset.value || busy.value || contextChanged.value;
  clearSession();
  contextChanged.value = hadWork;
}, { flush: 'sync' });
watch([() => sheet.value.x, () => sheet.value.y], () => {
  if (!props.modelValue) return;
  closePhoneTransfer();
  if (photoAsset.value?.blob === photoStore.reference?.blob && photoStore.matchesSheet) { restoreReference(); return; }
  if (!photoAsset.value && !busy.value) return;
  cancelOperation();
  forgetFit();
  error.value = null;
  needsRescan.value = !!photoAsset.value;
}, { flush: 'sync' });

function photoCanvas(bitmap: ImageBitmap, width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not decode stencil photo');
  ctx.drawImage(bitmap, 0, 0, width, height);
  return { canvas, image: rgbaToGray(ctx.getImageData(0, 0, width, height).data, width, height) };
}

async function loadFile(file: File, fromPhone = false) {
  if (!canOperate()) return;
  closePhoneTransfer();
  cancelOperation();
  error.value = null;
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
      const { canvas, image } = photoCanvas(bitmap, w, h);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .92));
      if (token !== operation || !canOperate()) return;
      if (!blob) throw new Error('Could not display stencil photo');
      // Keep the current photo and its confirmed edits until the new image decodes.
      resetWorkingPhoto();
      setPhoto({ blob, width: w, height: h });
      grayImage.value = image;
    } finally { bitmap.close(); }
  } catch {
    if (token === operation) { error.value = fromPhone ? 'phoneImage' : 'load'; busy.value = false; }
    return;
  }
  void detect();
}

const { dragOver, onDragEnter, onDragOver, onDragLeave, onDrop } = useStencilPhotoDrop({
  target: photoDropTarget,
  enabled: () => canOperate() && !busy.value && !dragging.value,
  load: loadFile,
  onAccept: closePhoneTransfer,
  onError: () => { error.value = 'dropImage'; },
});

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

async function detect(corners?: Quad, keepManual = false) {
  const asset = photoAsset.value;
  if (!asset || !canOperate()) return;
  const confirmed = keepManual ? manualEdits.value : null;
  cancelOperation();
  forgetFit();
  if (confirmed) manualEdits.value = confirmed;
  if (corners && !photoCalibrationMap(corners, sheet.value.x, sheet.value.y)) {
    error.value = 'corners';
    cornersNeedConfirmation.value = true;
    return;
  }
  busy.value = true;
  error.value = null;
  const token = operation;
  // Reopening a confirmed photo needs only its image and corners. Decode a
  // fresh analysis image only when the user asks to match again.
  let image = grayImage.value;
  if (!image) {
    try {
      const bitmap = await createImageBitmap(asset.blob);
      try {
        if (token !== operation || !canOperate()) return;
        image = photoCanvas(bitmap, asset.width, asset.height).image;
        grayImage.value = image;
      } finally { bitmap.close(); }
    } catch {
      if (token === operation) { error.value = 'load'; busy.value = false; }
      return;
    }
  }
  const { width, height } = image;
  const onResult = ({ quad: detected, result: found, error: detectionError }: CalibrationReply) => {
    if (token !== operation || !canOperate()) return;
    worker?.terminate();
    worker = null;
    const mx = width * .15, my = height * .15;
    quad.value = detected ?? [[mx, my], [width - mx, my], [width - mx, height - my], [mx, height - my]];
    needsRescan.value = false;
    result.value = found;
    error.value = detectionError;
    cornersNeedConfirmation.value = !detected;
    if (found) {
      const [top, bottom] = layers.value;
      if (!orientationChosen) {
        const facing = suggestedPhotoFacing({
          top: props.sharedSheet || c.value.jigPrintSide === 'top' ? top.items : [],
          bottom: props.sharedSheet || c.value.jigPrintSide === 'bottom' ? bottom.items : [],
        });
        if (facing !== null) photoFlipped.value = facing;
      }
      selection.value = { top: firstPhotoChoice(top.items), bottom: firstPhotoChoice(bottom.items) };
    }
    busy.value = false;
  };
  try {
    worker = new Worker(new URL('../lib/stencil-align/calibration.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<CalibrationReply>) => onResult(event.data);
    worker.onerror = () => onResult({ quad: corners ?? null, result: null, error: 'analysis' });
    worker.onmessageerror = () => onResult({ quad: corners ?? null, result: null, error: 'analysis' });
    // No reactive objects are sent. The image stays available for corner corrections.
    worker.postMessage({ image, stencilSizeX: sheet.value.x, stencilSizeY: sheet.value.y,
      topPads: props.sharedSheet || c.value.jigPrintSide === 'top' ? toRaw(padsFor('top')) : [],
      bottomPads: props.sharedSheet || c.value.jigPrintSide === 'bottom' ? toRaw(padsFor('bottom')) : [],
      boardWidth: boardSize.value.width, boardHeight: boardSize.value.height, quad: corners,
    } satisfies StencilPhotoInput);
  } catch { onResult({ quad: corners ?? null, result: null, error: 'analysis' }); }
}

const cornersReady = computed(() => !needsRescan.value && !!map.value && !(dragging.value && 'corner' in dragging.value)
  && error.value !== 'stencilNotFound' && error.value !== 'corners');
function retryPhotoMatch() {
  if (busy.value || dragging.value || editor.value || !quad.value || !cornersReady.value) return;
  void detect(quad.value, true);
}
function confirmCorners() {
  if (!quad.value || !map.value) return;
  cornersNeedConfirmation.value = false;
  void detect(quad.value);
}

function rotatePhotoView(direction: -1 | 1) {
  if (!photoAsset.value || dragging.value) return;
  photoQuarter.value = turnPhotoView(photoQuarter.value, direction);
}

function svgPoint(point: Vec2): Vec2 | null {
  const matrix = svg.value?.getScreenCTM();
  if (!matrix || !photoViewport.value) return null;
  const p = new DOMPoint(...point).matrixTransform(matrix.inverse());
  return photoViewport.value.toPhoto([p.x, p.y]);
}
function startCornerDrag(index: number, event: PointerEvent) {
  const canvas = svg.value, corners = quad.value;
  if (busy.value || dragging.value || editor.value || event.button !== 0 || !canvas || !corners) return;
  const point = svgPoint([event.clientX, event.clientY]);
  if (!point) return;
  event.preventDefault();
  const [x, y] = corners[index];
  dragging.value = { id: event.pointerId, corner: index, delta: [x - point[0], y - point[1]], original: corners };
  canvas.setPointerCapture(event.pointerId);
}
function startBoardDrag(side: JigPrintSide, event: PointerEvent) {
  const canvas = svg.value;
  if (!canvas || !canCalibrate.value || dragging.value || event.button !== 0 || !map.value
      || (editor.value && editor.value.side !== side)) return;
  const px = svgPoint([event.clientX, event.clientY]);
  if (!px) return;
  const [x, y] = map.value.photoToSheet(px);
  if (![x, y].every(Number.isFinite)) return;
  const original = editor.value;
  if (!original) startManual(side);
  if (editor.value?.side !== side) return;
  event.preventDefault();
  const [cx, cy] = boardPointInPhoto(editor.value.placement, side, [0, 0]);
  dragging.value = { id: event.pointerId, side, delta: [cx - x, cy - y], original };
  // The selected path switches to a draft binding on first interaction. Hold
  // the pointer on the stable SVG, so that drag survives the re-render.
  canvas.setPointerCapture(event.pointerId);
}
function updateDraft(center: Vec2) {
  const current = editor.value;
  if (!current || !center.every(Number.isFinite)) return;
  const placement = placePhotoCenter(current.placement, center);
  if (placement.x !== current.placement.x || placement.y !== current.placement.y) editor.value = { ...current, placement };
}
function updateDrag(point: Vec2) {
  const drag = dragging.value;
  if (!drag || !quad.value || !photoAsset.value) return;
  const p = svgPoint(point);
  if (!p) return;
  if ('corner' in drag) {
    const [x, y] = quad.value[drag.corner];
    const nextX = Math.max(0, Math.min(photoAsset.value.width, p[0] + drag.delta[0]));
    const nextY = Math.max(0, Math.min(photoAsset.value.height, p[1] + drag.delta[1]));
    if (Math.hypot(x - nextX, y - nextY) < .01) return;
    const next = [...quad.value] as Quad;
    next[drag.corner] = [nextX, nextY];
    quad.value = next;
  } else if (map.value) {
    const [x, y] = map.value.photoToSheet(p);
    updateDraft([x + drag.delta[0], y + drag.delta[1]]);
  }
}
function moveDrag(event: PointerEvent) {
  if (dragging.value?.id !== event.pointerId) return;
  pendingDragPoint = [event.clientX, event.clientY];
  if (!dragFrame) dragFrame = requestAnimationFrame(() => {
    const point = pendingDragPoint;
    clearDragFrame();
    if (point) updateDrag(point);
  });
}
function endDrag(event: PointerEvent) {
  const drag = dragging.value;
  if (!drag || drag.id !== event.pointerId) return;
  updateDrag([event.clientX, event.clientY]);
  clearDragFrame();
  dragging.value = null;
  if ('corner' in drag && quad.value) {
    // Moving away and back can replace the quad array without changing it.
    const [x, y] = quad.value[drag.corner], [ox, oy] = drag.original[drag.corner];
    if (Math.hypot(x - ox, y - oy) >= .01) void detect(quad.value);
  }
}
function cancelDrag(event: PointerEvent) {
  const drag = dragging.value;
  if (!drag || drag.id !== event.pointerId) return;
  clearDragFrame();
  dragging.value = null;
  if ('corner' in drag) quad.value = drag.original;
  else if (drag.original) editor.value = drag.original;
  else finishManual();
}

const handleRadius = computed(() => photoAsset.value ? Math.max(photoAsset.value.width, photoAsset.value.height) / 110 : 10);
const layerFeatures = computed(() => STENCIL_SIDES.map(side => {
  const pads = padsFor(side).filter(pad => pad.polarity === 'D');
  const parts = pads.flatMap(pad => pad.parts.filter(part => part.polarity === 'D' && part.points.length >= 3));
  const features = padFeatures(pads);
  return { side, parts, features, centers: features.map(pad => [pad.x, pad.y] as const) };
}));
const layers = computed(() => layerFeatures.value.map(({ side, parts, centers, features }) => {
  const found = result.value;
  const items = (found?.[side] ?? []).map((instance, index) => ({ index, instance,
    ...assessAutoPlacement(instance, side, centers, found ? { features, blobs: found.blobs } : undefined),
  }));
  return { side, parts, items };
}));
type PhotoChoice = (typeof layers.value)[number]['items'][number];
function firstPhotoChoice(items: readonly PhotoChoice[]) {
  const matching = items.filter(item => hasPhotoFacing(item.placement, photoFlipped.value));
  return (matching.find(item => !item.requiresCalibration) ?? matching[0] ?? items[0])?.index ?? null;
}

function selectedFor(side: JigPrintSide) {
  return layers.value[side === 'top' ? 0 : 1].items.find(item => item.index === selection.value[side]);
}
function chooseCopy(side: JigPrintSide, index: number) {
  if (editor.value || dragging.value || !canCalibrate.value) return;
  const replaceManual = !!manualConfirmed.value[side];
  manualConfirmed.value[side] = null;
  selection.value[side] = !replaceManual && selection.value[side] === index ? null : index;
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
    return auto && hasPhotoFacing(auto.placement, photoFlipped.value) && !auto.requiresCalibration && fits(auto.placement, side)
      ? auto.placement : null;
  };
  return { top: props.sharedSheet || c.value.jigPrintSide === 'top' ? eligible('top') : null,
    bottom: props.sharedSheet || c.value.jigPrintSide === 'bottom' ? eligible('bottom') : null };
});
const samePhotoBasis = computed(() => {
  const saved = photoStore.reference, corners = quad.value;
  return !!saved && !!corners && saved.blob === photoAsset.value?.blob && photoStore.matchesSheet
    && saved.quad.every(([x, y], i) => corners[i][0] === x && corners[i][1] === y);
});
function existing(side: JigPrintSide) {
  const saved = photoStore.reference;
  const pose = c.value.stencilPlacements[side];
  return samePhotoBasis.value && saved?.sides.includes(side) && !store.stencilPlacementDrafts[side] && isValidPlacement(pose) ? pose : null;
}
const registeredPhotoSides = computed(() => samePhotoBasis.value
  ? STENCIL_SIDES.filter(side => !!photoStore.confirmedPlacements?.[side]) : []);
function status(side: JigPrintSide) {
  if (editor.value?.side === side) return 'statusEditing';
  if (manualConfirmed.value[side]) return 'statusManual';
  if (updates.value[side]) return 'statusPhotoMatch';
  if (selectedFor(side)) return 'statusReview';
  const saved = existing(side);
  if (hasPhotoFacing(saved, photoFlipped.value)) return 'statusPhotoSaved';
  return saved ? 'statusReview' : 'statusNoMatch';
}
function copyReview(item: PhotoChoice, side: JigPrintSide) {
  if (!hasPhotoFacing(item.placement, photoFlipped.value)) return 'placement.photoOrientationReview';
  if (!fits(item.placement, side)) return 'placement.photoOutside';
  if (item.reviewReason === 'ambiguous') return 'placement.photoAmbiguousReview';
  if (item.reviewReason === 'coverage') return 'placement.photoPartialReview';
  if (item.reviewReason === 'geometry') return 'placement.photoGeometryReview';
  return item.requiresCalibration ? 'placement.photoResidualReview' : null;
}
function choosePrintOrientation(flipped: boolean) {
  if (!canOperate() || busy.value || dragging.value || editor.value || flipped === photoFlipped.value) return;
  orientationChosen = true;
  photoFlipped.value = flipped;
  for (const { side, items } of layers.value) {
    // Keep an explicit deselection and a selected copy that still agrees.
    const current = selectedFor(side);
    if (current && !hasPhotoFacing(current.placement, flipped)) selection.value[side] = firstPhotoChoice(items);
  }

}

function startManual(side: JigPrintSide) {
  if (!canCalibrate.value || dragging.value || editor.value) return;
  const other = side === 'top' ? 'bottom' : 'top';
  const peer = updates.value[other] ?? selectedFor(other)?.placement ?? existing(other);
  const seed = calibrationSeed(peer, sheet.value.x, sheet.value.y, boardSize.value.width, boardSize.value.height);
  const selected = selectedFor(side)?.placement;
  const initial = manualConfirmed.value[side] ?? (hasPhotoFacing(selected ?? null, photoFlipped.value) ? selected : null)
    ?? existing(side) ?? selected ?? seed;
  editor.value = { side, placement: fitPhotoFacing(initial, photoFlipped.value) };
  void nextTick(() => { if (editor.value?.side === side) svg.value?.focus({ preventScroll: true }); });
}
const draftFits = computed(() => !!editor.value && fits(editor.value.placement, editor.value.side));
function moveBy(dx: number, dy: number) {
  if (!editor.value || dragging.value || !canCalibrate.value) return;
  const [x, y] = boardPointInPhoto(editor.value.placement, editor.value.side, [0, 0]);
  updateDraft(photoViewport.value?.nudge([x, y], [dx, dy]) ?? [x + dx, y + dy]);
}
function turnBoard() {
  if (!editor.value || dragging.value) return;
  editor.value = { ...editor.value, placement: rotatePhotoPlacement(editor.value.placement) };
}
function draftKey(event: KeyboardEvent) {
  const amount = event.shiftKey ? .5 : FINE_STEP;
  const directions: Partial<Record<string, Vec2>> = { ArrowLeft: [-amount, 0], ArrowRight: [amount, 0], ArrowUp: [0, amount], ArrowDown: [0, -amount] };
  const move = directions[event.key];
  if (!move || !editor.value) return;
  event.preventDefault();
  moveBy(...move);
}
function finishManual() {
  const side = editor.value?.side;
  if (!side || dragging.value) return;
  editor.value = null;
  void nextTick(() => photoDropTarget.value?.querySelector<HTMLButtonElement>(`[data-edit-photo-side="${side}"]`)
    ?.focus({ preventScroll: true }));
}
function confirmManual() {
  if (!editor.value || !draftFits.value || !canCalibrate.value || dragging.value) return;
  manualConfirmed.value[editor.value.side] = editor.value.placement;
  orientationChosen = true;
  finishManual();
}

function faceOverlays(side: JigPrintSide, index: number) {
  // A drag only changes one draft, so the opposite face keeps its cached paths.
  const draft = computed(() => editor.value?.side === side ? editor.value.placement : null);
  return computed(() => {
    const project = map.value?.sheetToPhoto;
    if (!project || !cornersReady.value || cornersNeedConfirmation.value) return [];
    const { parts, items } = layers.value[index];
    const placed = draft.value ?? manualConfirmed.value[side];
    const saved = existing(side);
    const sources = placed ? [{ key: 'manual', placement: placed, selected: true }]
      : items.length && (selection.value[side] !== null || !saved) ? items.map(item => ({ key: String(item.index), placement: item.placement,
        selected: item.index === selection.value[side] }))
      : saved ? [{ key: 'saved', placement: saved, selected: true }] : [];
    return sources.map(({ key, placement, selected }) => {
      const ring = (points: ReadonlyArray<readonly [number, number]>) => 'M' + points.map(point => {
        const [x, y] = project(boardPointInPhoto(placement, side, point));
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join('L') + 'Z';
      return { key: `${side}-${key}`, side, selected, outline: ring(outline.value),
        pads: parts.map(part => ring(part.points) + (part.holes?.map(ring).join('') ?? '')).join('') };
    });
  });
}
const overlayLayers = STENCIL_SIDES.map(faceOverlays);
const displayedLayers = computed(() => props.sharedSheet ? layers.value : layers.value.filter(layer => layer.side === c.value.jigPrintSide));
const overlays = computed(() => overlayLayers.flatMap(layer => layer.value)
  .filter(overlay => props.sharedSheet || overlay.side === c.value.jigPrintSide));
function overlayInteractive(side: JigPrintSide, selected: boolean) {
  return selected && canCalibrate.value && (!editor.value || editor.value.side === side);
}
function confirmedPose(side: JigPrintSide) {
  const pose = manualConfirmed.value[side] ?? (selectedFor(side) ? null : existing(side));
  return hasPhotoFacing(pose, photoFlipped.value) ? pose : null;
}
const showPhotoRetry = computed(() => canCalibrate.value && !editor.value && displayedLayers.value.some(({ side, parts, items }) => {
  const choice = selectedFor(side);
  return parts.length && !confirmedPose(side) && (!items.length || choice?.requiresCalibration && hasPhotoFacing(choice.placement, photoFlipped.value));
}));
const scaleWarning = computed(() => {
  const found = result.value;
  if (!found) return null;
  const reference = [...found.top, ...found.bottom].filter(i => i.inliers >= 8).sort((a, b) => b.inliers - a.inliers)[0];
  if (!reference || Math.abs(reference.scale - 1) <= .03) return null;
  return { x: (sheet.value.x / reference.scale).toFixed(0), y: (sheet.value.y / reference.scale).toFixed(0) };
});
const applicationPlan = computed(() => !editor.value && photoFacingApplication(c.value.stencilPlacements, updates.value,
  photoFlipped.value, !!props.sharedSheet, registeredPhotoSides.value));
const slotsOverlap = computed(() => !!props.sharedSheet && !!applicationPlan.value
  && stencilPlacementStatus({ ...c.value, stencilPlacementEnabled: true, stencilSharedSheet: true,
    stencilPlacements: applicationPlan.value.plans }) === 'pockets-overlap');
const canApply = computed(() => !!applicationPlan.value && !slotsOverlap.value);
const applyLabel = computed(() => {
  const plan = applicationPlan.value;
  if (!props.sharedSheet || !plan || plan.plans.top && plan.plans.bottom) return t('placement.apply');
  return t('placement.applyPhotoSideOnly', { side: t(plan.plans.top ? 'placement.topCopies' : 'placement.bottomCopies') });
});
function apply() {
  const asset = photoAsset.value, corners = quad.value, application = applicationPlan.value;
  if (!canApply.value || !asset || !corners || !application) return;
  const changes = updates.value;
  const { plans, review } = application;
  const sides = STENCIL_SIDES.filter(side => !!changes[side]
    || registeredPhotoSides.value.includes(side) && hasPhotoFacing(plans[side], photoFlipped.value));
  store.setStencilPlacements(plans);
  for (const side of STENCIL_SIDES) if (review[side]) store.setStencilPlacementDraft(side, review[side]);
  photoStore.saveReference({ ...asset, quad: corners, quarter: photoQuarter.value,
    sheetX: sheet.value.x, sheetY: sheet.value.y, sides });
  const side = c.value.jigPrintSide;
  if (props.sharedSheet && !plans[side]) c.value.jigPrintSide = changes.top ? 'top' : 'bottom';
  close();
}
const signed = (v: number) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
const poseCaption = (p: BoardPlacement) => t('placement.photoPose', { x: signed(p.x), y: signed(p.y), angle: p.quarter * 90 });
</script>

<template>
  <el-dialog :model-value="modelValue" :title="t('placement.dialogTitle')" class="stencil-photo-dialog"
    :width="photoUrl && !phoneOpen ? '760px' : '500px'" append-to-body align-center :close-on-click-modal="false" :z-index="3200"
    @update:model-value="(value: boolean) => value || close()">
    <div ref="photoDropTarget" class="photo-align" :class="{ 'is-file-drop': dragOver }"
      @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
      <input ref="fileInput" type="file" accept="image/*" hidden @change="onFileChange" />

      <StencilPhotoTransferPanel v-if="phoneOpen" :phase="phonePhase" :session="phoneSession"
        :seconds-remaining="phoneSeconds" :error="phoneState" @back="backToPhoto" @retry="showPhoneTransfer" />
      <template v-else-if="!photoUrl">
        <p class="intro">{{ t('placement.dialogIntro') }}</p>
        <button type="button" class="photo-drop" :disabled="busy || store.gerberImporting" @click="fileInput?.click()">
          <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
            <path d="M3.5 7.5h3.5l1.8-2.5h6.4l1.8 2.5h3.5v11h-17z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
            <circle cx="12" cy="13" r="3.3" fill="none" stroke="currentColor" stroke-width="1.4" />
          </svg>
          <span>{{ t(busy ? 'placement.detecting' : 'placement.choosePhoto') }}</span>
          <small v-if="!busy" class="photo-drop-hint">{{ t('placement.dropPhotoHint') }}</small>
        </button>
        <button v-if="phoneAvailable" ref="phoneEntry" class="phone-photo-start" type="button"
          :disabled="busy || store.gerberImporting" @click="showPhoneTransfer">
          <span class="phone-photo-glyph" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="19" height="19">
              <path d="M3 3h5v5H3zm9 0h5v5h-5zM3 12h5v5H3zm9 0h2v2h-2zm4 4h1v1h-1zm-4 1h1m4-5v1" />
            </svg>
          </span>
          <span class="phone-photo-copy"><strong>{{ t('placement.phone.choose') }}</strong><small>{{ t('placement.phone.hint') }}</small></span>
          <svg class="phone-photo-arrow" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="m8 5 5 5-5 5" /></svg>
        </button>
        <p v-if="contextChanged" class="result-warning" role="status">{{ t('placement.photoContextChanged') }}</p>
        <p v-if="error" class="result-error" role="alert">{{ errorMessage }}</p>
      </template>

      <div v-else class="workspace">
        <div class="photo-column">
          <div class="photo-toolbar">
            <div v-if="photoViewport" class="photo-view-controls" role="group" :aria-label="t('placement.photoRotationView')">
              <button type="button" class="photo-view-turn" :disabled="!!dragging"
                :aria-label="t('placement.photoRotateLeft')" :title="t('placement.photoRotateLeft')" @click="rotatePhotoView(-1)">
                <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                  <path d="M4 3v5h5M4.5 7.5a6 6 0 1 1-.1 5" />
                </svg>
              </button>
              <button type="button" class="photo-view-turn" :disabled="!!dragging"
                :aria-label="t('placement.photoRotateRight')" :title="t('placement.photoRotateRight')" @click="rotatePhotoView(1)">
                <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                  <path d="M16 3v5h-5M15.5 7.5a6 6 0 1 0 .1 5" />
                </svg>
              </button>
            </div>
            <StencilPhotoOrientation :flipped="photoFlipped" :disabled="busy || !!dragging || !!editor || store.gerberImporting"
              @update:flipped="choosePrintOrientation" />
          </div>
          <div class="photo-frame" :class="{ busy, 'is-editing': !!editor, 'is-moving': dragging && 'side' in dragging }">
            <svg v-if="photoAsset && photoViewport" ref="svg" :viewBox="photoViewport.viewBox" class="photo-svg"
              :tabindex="editor ? 0 : undefined" :role="editor ? 'group' : 'img'" :aria-label="t('placement.dialogTitle')"
              :aria-describedby="editor ? canvasHintId : undefined" @keydown="draftKey"
              @pointermove="moveDrag" @pointerup="endDrag" @pointercancel="cancelDrag" @lostpointercapture="cancelDrag">
              <g :transform="photoViewport.transform">
                <image :href="photoUrl" x="0" y="0" :width="photoAsset.width" :height="photoAsset.height" />
                <g v-for="o in overlays" :key="o.key" class="copy-overlay"
                  :class="[o.side, { selected: o.selected, draggable: overlayInteractive(o.side, o.selected),
                    editing: editor?.side === o.side, dimmed: editor && editor.side !== o.side }]">
                  <path :d="o.outline" class="copy-outline" @pointerdown="overlayInteractive(o.side, o.selected) && startBoardDrag(o.side, $event)" />
                  <path :d="o.pads" class="copy-pads" />
                </g>
                <g v-if="quad" class="sheet-quad" :class="{ 'is-locked': !!editor }">
                  <path :d="`M${quad.map(p => p.join(',')).join('L')}Z`" />
                  <circle v-for="(p, i) in quad" :key="i" :cx="p[0]" :cy="p[1]" :r="handleRadius" class="corner-handle"
                    :aria-label="t('placement.cornerHandle', { n: i + 1 })" @pointerdown="startCornerDrag(i, $event)" />
                </g>
              </g>
            </svg>
            <div v-if="busy" class="busy-overlay" aria-live="polite">{{ t('placement.detecting') }}</div>
          </div>
          <p :id="canvasHintId" v-if="editor" class="photo-canvas-hint">{{ t('placement.photoDragHint') }}</p>
        </div>

        <aside class="results" :aria-busy="busy">
          <div class="photo-reference">
            <p class="sheet-size">{{ t('placement.sheetSize', { x: sheet.x, y: sheet.y }) }}</p>
            <template v-if="needsRescan">
              <p class="result-warning" role="status">{{ t('placement.photoSizeChanged') }}</p>
              <button type="button" class="secondary" :disabled="busy || !!dragging" @click="detect(quad ?? undefined)">
                {{ t('placement.reanalyzePhoto') }}
              </button>
            </template>
            <p v-else-if="!editor" class="corners-hint">{{ t('placement.cornersHint') }}</p>
            <p v-if="error" class="result-error" role="status">{{ errorMessage }}</p>
            <p v-if="scaleWarning" class="result-warning">{{ t('placement.scaleWarning', scaleWarning) }}</p>
            <button v-if="cornersNeedConfirmation" type="button" class="secondary" :disabled="busy || !map || !!dragging"
              @click="confirmCorners">{{ t('placement.confirmCorners') }}</button>
          </div>

          <p class="face-list-label">{{ t('placement.photoBoardSides') }}</p>
          <section v-for="group in displayedLayers" :key="group.side" class="side-results" :class="[group.side, { 'is-editing': editor?.side === group.side }]">
            <div class="side-heading">
              <h3>{{ t(`placement.${group.side}Copies`) }}</h3>
              <span v-if="!busy" class="photo-status" :class="status(group.side)" role="status">
                {{ t(`placement.${status(group.side)}`) }}
              </span>
            </div>

            <div v-if="editor?.side === group.side" class="manual-editor">
              <p v-if="!group.parts.length" class="none">{{ t('placement.manualPhotoNoPads') }}</p>
              <div class="manual-position">
                <span class="manual-readout">{{ poseCaption(editor.placement) }}</span>
                <button type="button" class="secondary rotate-board" :disabled="!!dragging" @click="turnBoard">
                  <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M15.5 3.5v5h-5M15.2 8a5.8 5.8 0 1 0 .1 4.8" /></svg>
                  {{ t('placement.rotatePhoto') }}
                </button>
              </div>
              <p v-if="!draftFits" class="result-warning" role="status">{{ t('placement.photoOutside') }}</p>
              <div class="manual-actions">
                <button type="button" class="secondary" :disabled="!!dragging" @click="finishManual">{{ t('placement.cancel') }}</button>
                <button type="button" class="secondary confirm" :disabled="!draftFits || !canCalibrate || !!dragging" @click="confirmManual">
                  {{ t('placement.confirmPhotoSide') }}
                </button>
              </div>
            </div>
            <template v-else>
              <p v-if="!group.parts.length" class="none">{{ t('placement.noLayer') }}</p>
              <p v-else-if="canCalibrate && !group.items.length && !confirmedPose(group.side) && !existing(group.side)" class="none">
                {{ t('placement.notFound') }}
              </p>
              <p v-if="confirmedPose(group.side)" class="manual-readout">{{ poseCaption(confirmedPose(group.side)!) }}</p>
              <template v-if="!confirmedPose(group.side) || group.items.length > 1">
                <button v-for="item in group.items" :key="item.index" type="button" class="copy-choice"
                  :class="{ active: !confirmedPose(group.side) && selection[group.side] === item.index }"
                  :aria-pressed="!confirmedPose(group.side) && selection[group.side] === item.index"
                  :disabled="!canCalibrate || !!editor || !!dragging" @click="chooseCopy(group.side, item.index)">
                  <strong v-if="group.items.length > 1">{{ t('placement.copy', { n: item.index + 1 }) }}</strong>
                  <span>{{ t('placement.copyDetail', { matched: item.matchedOpenings ?? item.instance.inliers, total: item.instance.total,
                    x: signed(item.placement.x), y: signed(item.placement.y), angle: item.placement.quarter * 90 }) }}</span>
                  <span v-if="copyReview(item, group.side)" class="copy-note">{{ t(copyReview(item, group.side)!) }}</span>
                </button>
              </template>
              <p v-if="!group.items.length && existing(group.side) && !confirmedPose(group.side)" class="copy-note">
                {{ t('placement.photoOrientationReview') }}
              </p>
              <button type="button" class="secondary manual-open" :data-edit-photo-side="group.side"
                :disabled="!canCalibrate || !!editor || !!dragging" @click="startManual(group.side)">{{ t('placement.calibratePhotoSide') }}</button>
            </template>
          </section>

          <p v-if="slotsOverlap" class="result-warning" role="status">{{ t('placement.pocketsOverlap') }}</p>
          <button v-if="showPhotoRetry" type="button" class="secondary photo-retry" @click="retryPhotoMatch">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 6V2m0 0h4m4 0h4v4m0 4v4h-4m-4 0H2v-4M5 8h6M8 5v6" /></svg>
            {{ t('placement.tryPhotoAlign') }}
          </button>
          <div class="photo-replace-actions">
            <button type="button" class="secondary" :disabled="busy" @click="fileInput?.click()">{{ t('placement.replacePhoto') }}</button>
            <button v-if="phoneAvailable" ref="phoneEntry" type="button" class="secondary" :disabled="busy || !!dragging || store.gerberImporting"
              @click="showPhoneTransfer">{{ t('placement.phone.choose') }}</button>
          </div>
        </aside>
      </div>
    </div>
    <template v-if="photoUrl && !phoneOpen" #footer>
      <div class="dialog-actions">
        <el-button @click="close">{{ t('placement.cancel') }}</el-button>
        <el-button type="primary" :disabled="!canApply" @click="apply">{{ applyLabel }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.photo-align { --photo-front-ink: #6f56b3; --photo-back-ink: #2ec5f2; color: var(--text-default); }
.intro { margin: 0 0 12px; color: var(--text-secondary); font-size: 12px; line-height: 1.6; }
.photo-drop { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 132px; padding: 12px; border: 1px dashed var(--surface-line); border-radius: var(--radius-control); background: var(--surface-well); color: var(--text-secondary); font: inherit; cursor: pointer; }
.photo-drop:hover, .photo-align.is-file-drop .photo-drop { border-color: var(--interaction-ink); color: var(--interaction-ink); }
.photo-drop-hint { color: var(--text-secondary); font-size: 12px; }
.photo-drop:focus-visible, .phone-photo-start:focus-visible { outline: 2px solid var(--interaction-ink); outline-offset: 2px; }
.phone-photo-start { display: flex; width: 100%; align-items: center; gap: 10px; margin-top: 10px; padding: 8px 10px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-raised); color: var(--text-default); font: inherit; text-align: start; cursor: pointer; transition: var(--control-transition); }
.phone-photo-start:hover:enabled { border-color: var(--interaction-ink); background: var(--surface-well); }
.phone-photo-start:disabled { opacity: .55; cursor: default; }
.phone-photo-glyph { display: grid; place-items: center; width: 32px; height: 32px; flex: none; border-radius: calc(var(--radius-control) - 2px); background: var(--surface-well); color: var(--text-brand); }
.phone-photo-start svg { fill: none; stroke: currentColor; stroke-width: 1.3; stroke-linecap: round; stroke-linejoin: round; }
.phone-photo-copy { display: grid; flex: 1; gap: 2px; min-width: 0; }
.phone-photo-copy strong { font-size: 13px; font-weight: var(--font-weight-strong); }
.phone-photo-copy small { color: var(--text-secondary); font-size: 11px; }
.phone-photo-arrow { flex: none; color: var(--text-secondary); }
.photo-replace-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.photo-align.is-file-drop .photo-drop { background: var(--surface-raised); }
.photo-align.is-file-drop .photo-frame { outline: 2px solid var(--interaction-ink); outline-offset: -2px; }
.photo-align.is-file-drop .photo-svg { opacity: .75; }
.workspace { display: grid; grid-template-columns: minmax(0, 1fr) minmax(210px, 34%); column-gap: 16px; align-items: start; }
.photo-column { min-width: 0; display: grid; gap: 8px; }
.photo-toolbar { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 8px; }
.photo-frame { position: relative; min-height: 0; border-radius: var(--radius-control); overflow: hidden; background: var(--surface-well); }
.photo-svg { display: block; width: 100%; max-height: 58dvh; touch-action: none; }
.photo-svg:focus { outline: none; }
.photo-svg:focus-visible { outline: 2px solid var(--interaction-border); outline-offset: -2px; }
.photo-frame.busy .photo-svg { opacity: .6; }
.photo-view-controls { display: flex; gap: 1px; padding: 1px 2px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-raised); }
.photo-canvas-hint { margin: 0; padding-inline: 2px; color: var(--text-secondary); font-size: var(--body-sm-font-size); line-height: 1.5; }
@media (min-width: 681px) {
  .photo-column { position: sticky; top: 0; }
  .results { max-height: min(67dvh, 640px); overflow-y: auto; overscroll-behavior: contain; }
}
@media (max-width: 680px) { .workspace { grid-template-columns: minmax(0, 1fr); row-gap: 14px; } }
@media (max-width: 430px) { .photo-toolbar { grid-template-columns: minmax(0, 1fr); } .photo-view-controls { width: fit-content; } }
.photo-view-turn { display: grid; place-items: center; width: 30px; height: 30px; border: 0; border-radius: calc(var(--radius-control) - 3px); background: transparent; color: var(--text-default); cursor: pointer; }
.photo-view-turn svg { fill: none; stroke: currentColor; stroke-width: 1.5px; stroke-linecap: round; stroke-linejoin: round; }
.photo-view-turn:hover:enabled, .photo-view-turn:focus-visible { background: var(--surface-well); color: var(--text-brand); }
.photo-view-turn:disabled { cursor: default; opacity: .5; }
.busy-overlay { position: absolute; inset: auto 0 0; padding: 8px; background: rgba(0, 0, 0, .55); color: #fff; font-size: 12px; text-align: center; }
.sheet-quad path { fill: none; stroke: #2fd16b; vector-effect: non-scaling-stroke; stroke-width: 2px; pointer-events: none; }
.corner-handle { fill: rgba(47, 209, 107, .35); stroke: #2fd16b; stroke-width: 2px; vector-effect: non-scaling-stroke; cursor: grab; }
.corner-handle:active { cursor: grabbing; }
.sheet-quad.is-locked .corner-handle { pointer-events: none; opacity: .35; }
.copy-overlay path { fill: none; vector-effect: non-scaling-stroke; }
.copy-overlay .copy-outline { stroke-width: 2px; stroke-dasharray: 6 4; opacity: .7; }
.copy-overlay .copy-pads { stroke-width: 1.2px; opacity: .55; }
.copy-overlay.selected .copy-outline { opacity: 1; stroke-dasharray: none; }
.copy-overlay.selected .copy-pads { opacity: 1; }
.copy-overlay.top path { stroke: var(--photo-front-ink); }
.copy-overlay.bottom path { stroke: var(--photo-back-ink); }
.results { display: flex; flex-direction: column; gap: 9px; min-width: 0; padding: 2px 4px 2px 1px; scrollbar-width: thin; font-size: var(--body-sm-font-size); }
.results p { margin: 0; line-height: 1.55; }
.face-list-label { color: var(--text-secondary); font-weight: var(--font-weight-medium); }
.sheet-size { font-weight: 600; }
.corners-hint { color: var(--text-secondary); }
.result-error { color: var(--el-color-danger, #d64545); }
.result-warning { color: var(--el-color-warning, #b7791f); }
.side-results { display: flex; flex-direction: column; gap: 6px; padding: 8px 9px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); }
.side-results.is-editing { border-color: var(--interaction-border); }
.side-results h3 { display: flex; align-items: center; gap: 6px; margin: 0; font-size: var(--body-sm-font-size); font-weight: var(--font-weight-strong); }
.side-results h3::before { content: ''; width: 10px; height: 3px; border-radius: 2px; background: currentColor; }
.side-results.top h3::before { background: var(--photo-front-ink); }
.side-results.bottom h3::before { background: var(--photo-back-ink); }
.none { color: var(--text-tertiary); }
.copy-choice { display: grid; gap: 3px; padding: 6px 7px; border: 1px solid transparent; border-radius: var(--radius-inner); background: transparent; color: inherit; font: inherit; text-align: start; overflow-wrap: anywhere; cursor: pointer; }
.copy-choice.active { border-color: color-mix(in srgb, var(--interaction-border) 45%, var(--surface-line)); background: var(--control-selection-surface); }
.copy-choice:hover:enabled:not(.active) { border-color: var(--surface-line); background: var(--surface-well); }
.copy-choice span { color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.copy-note, .copy-choice .copy-note { color: var(--text-warning, var(--text-secondary)); font-size: 11px; line-height: 1.5; }
.secondary { align-self: flex-start; padding: 6px 10px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: transparent; color: var(--text-default); font: inherit; cursor: pointer; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.photo-reference { display: grid; gap: 5px; }
.side-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px; }
.photo-status { display: inline-flex; align-items: center; padding: 2px 6px; border-radius: var(--radius-full); background: var(--surface-well); color: var(--text-secondary); font-size: 11px; line-height: 1.5; }
.photo-status:is(.statusManual, .statusPhotoMatch, .statusPhotoSaved, .statusEditing) { color: var(--interaction-ink); }
.photo-status.statusEditing { background: var(--control-selection-surface); }
.photo-status.statusReview { color: var(--text-warning, var(--text-secondary)); background: var(--status-warning-surface-l1); }
.copy-overlay .copy-pads { pointer-events: none; }
.copy-overlay.draggable .copy-outline { fill: color-mix(in srgb, white 8%, transparent); cursor: grab; }
.copy-overlay.draggable:hover .copy-outline, .copy-overlay.editing .copy-outline { stroke-width: 2.7px; opacity: 1; }
.copy-overlay.dimmed { opacity: .5; }
.photo-frame.is-moving :is(.photo-svg, .copy-outline) { cursor: grabbing; }
.manual-editor { display: grid; gap: 8px; min-width: 0; color: var(--text-secondary); }
.manual-position { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 5px 8px; }
.manual-readout { color: var(--text-secondary); overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.manual-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 5px; }
.secondary { transition: border-color var(--motion-fast) var(--ease-out), background-color var(--motion-fast) var(--ease-out); }
.secondary:hover:enabled { border-color: var(--interaction-ink); background: var(--surface-well); }
.secondary.confirm { border-color: var(--interaction-border); color: var(--interaction-ink); }
.secondary:focus-visible, .copy-choice:focus-visible { outline: 2px solid var(--interaction-border); outline-offset: -2px; }
.secondary:disabled, .copy-choice:disabled { cursor: default; opacity: .6; }
.rotate-board, .photo-retry { display: inline-flex; align-items: center; gap: 5px; }
.rotate-board svg, .photo-retry svg { flex: none; fill: none; stroke: currentColor; stroke-width: 1.3; stroke-linecap: round; stroke-linejoin: round; }
</style>

<style>
.stencil-photo-dialog.el-dialog { max-width: calc(100vw - 32px); max-height: calc(100dvh - 32px); padding: 20px; border: 1px solid var(--surface-line); border-radius: var(--radius-dialog); corner-shape: var(--corner-shape); box-shadow: var(--shadow-float); display: flex; flex-direction: column; }
.stencil-photo-dialog .el-dialog__body { min-height: 0; overflow-y: auto; padding: 0; }
.stencil-photo-dialog .el-dialog__footer { margin-top: 16px; padding: 0; }
</style>
