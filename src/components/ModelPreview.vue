<script setup lang="ts">
import { ref, computed, defineAsyncComponent, h, onMounted, onBeforeUnmount, watch, shallowRef } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { ElMessage, ElMessageBox } from "element-plus";
import { useI18n } from "vue-i18n";
import { useConfigStore } from "../stores/config";
import { useStencilPhotoStore } from '../stores/stencil-photo';
import { useUiStore } from "../stores/ui";
import { observePreviewResize } from "../lib/preview-resize";
import { previewPartParams, scadPartHash } from '../lib/model-params';
import { createPreviewParameterCache, watchPreviewGeometryChanges } from '../lib/preview-params';
import { useWorkSessionStore } from "../stores/work-session";
import { GenerationTasks, isGenerationCancelled } from "../lib/generation-tasks";
import { cacheStlPart, clearStlCache, type StlCacheEntry } from "../lib/stl-cache";
import { animateJigVisibility, buildAssemblyShaderWarmup, buildJigAssembly, disposeJigAssembly, inheritJigVisibility, recolorJigAssembly,
  setJigExplosion, setJigPartsOpacity, setJigReliefInspection, setJigVisibility, setSharedJigPrintingSide, stepJigVisibility } from "../lib/jig-assembly";
import { activeReliefRegions, effectiveInsertHeight, effectiveJigPrintSide, type JigPrintSide } from '../lib/component-relief';
import { activeBoardPlacement, isValidPlacement, sharedStencilSheetActive, STENCIL_SIDES } from '../lib/stencil-placement';
import { createSharedSlotPicker, layoutSlotBadge, slotBadgeSide, SLOT_BADGE_INSET, SLOT_GUIDES } from '../lib/jig-slot-guides';
import { trackSlotPress, type SlotPointerPoint } from '../lib/preview-slot-pointer';
import { getModelPalette } from "../lib/model-palette";
import { usePartMetrics, type PartMetrics } from "../composables/usePartMetrics";
import { useCompletionFeedback } from "../composables/useCompletionFeedback";
import { reviewStencilSizeForExport } from "../lib/stencil-export-review";
import { reviewOutlineForExport } from "../lib/outline-export-review";
import { defaultExportName, validExportName } from "../lib/export-name";
import { exportsBothJigSides, isReversibleJig, isSeparateJig } from '../lib/jig-printing';
import { modelExportPlan, captureModelExportParts, exportModels, ModelExportError, type ModelPartName, type ModelExportPart, type ModelExportProgress, type ModelExportFormat } from "../lib/model-export";
import { serializeStencilDxf, type AperturePolygon } from '../lib/stencil-dxf';
import { createLaserStencilPreviewGeometry } from '../lib/laser-stencil-preview';
import { primaryStencilExportFormat } from '../lib/stencil-fabrication';
import { exportReadiness, firstInvalidJigTray, fixturePlacementStatus, missingJigRelief, placementExportStatus } from "../lib/export-readiness";
import { createPreviewCameraMotion, createPreviewFramingMotion, matchesPreviewView, type PreviewView } from "../lib/preview-camera-motion";
import JigFixtureSidePicker from './JigFixtureSidePicker.vue';
import SlidingIndicator from "./SlidingIndicator.vue";
import LiquidSegmentTrack from "./LiquidSegmentTrack.vue";
import PreviewModeAction from "./PreviewModeAction.vue";
import ActionStatusIcon from "./ActionStatusIcon.vue";
import { vAppTooltip } from '../directives/app-tooltip';
import * as THREE from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { createPreviewEnvironment, linkShaders, warmPreviewEnvironment } from '../lib/preview-warmup';
import { previewAntialias, previewPixelRatio } from '../lib/preview-render-quality';

type PartName = ModelPartName;
type PreviewName = PartName | "assembly";
const JIG_PARTS = ["insert", "base", "cover"] as const;

const StencilInspection = defineAsyncComponent(() => import("./StencilInspection.vue"));
const LASER_PREVIEW_SHEET_MARGIN = 12;

const store = useConfigStore();
const photoStore = useStencilPhotoStore();
const workSession = useWorkSessionStore();
const props = defineProps<{ choosingPanel?: boolean; importError?: string | null }>();
const emit = defineEmits<{ reviewStencilSize: []; reviewBoardOutline: []; reviewStencilPlacement: []; reviewComponentRelief: []; pickGerber: []; dropGerber: [file: File] }>();
const ui = useUiStore();
const modelPalette = computed(() => getModelPalette(ui.skin));
const colorHex = (color: number) => `#${color.toString(16).padStart(6, "0")}`;
const paletteStyles = computed(() => ({
  '--model-pcb': colorHex(modelPalette.value.pcb),
  '--model-metal': ui.skin === 'classic' ? '#99A8B5' : colorHex(modelPalette.value.metalStencil),
  '--measure-selection-a': colorHex(modelPalette.value.selection.a),
  '--measure-selection-b': colorHex(modelPalette.value.selection.b),
  ...(ui.skin === 'sakura' ? {
    '--measure-direct': colorHex(modelPalette.value.measurement.direct),
    '--measure-horizontal': colorHex(modelPalette.value.measurement.horizontal),
    '--measure-vertical': colorHex(modelPalette.value.measurement.vertical),
    '--measure-direct-text': ui.resolvedTheme === 'dark' ? '#F5A6C5' : '#B63F70',
    '--measure-horizontal-text': ui.resolvedTheme === 'dark' ? '#8EB2FF' : '#4169D8',
    '--measure-vertical-text': ui.resolvedTheme === 'dark' ? '#CABADB' : '#78658B',
  } : {}),
}));
const { t } = useI18n();
const canvasEl = ref<HTMLCanvasElement | null>(null);
const containerEl = ref<HTMLElement | null>(null);
// Imports or a mode switch may finish before this async component mounts.
/** Present only for a frameless sheet: the same openings, centred on that sheet. */
interface ApertureInspection {
  openings: AperturePolygon[];
  sheet?: { outline: [number, number][]; openings: AperturePolygon[] };
}
const activePart = ref<PreviewName>(store.config.appMode === "stencil"
  ? (store.config.stencilPadsTop.length || !store.config.stencilPadsBottom.length ? "stencil_top" : "stencil_bottom")
  : "insert");
const loading = ref(false);
const activeExportFormat = ref<ModelExportFormat | null>(null);
const exporting = computed(() => activeExportFormat.value !== null);
const exportProgress = shallowRef<ModelExportProgress | null>(null);
const { completed: refreshCompleted, complete: completeRefresh, reset: resetRefresh } = useCompletionFeedback();
const { completed: exportCompleted, complete: completeExport, reset: resetExport } = useCompletionFeedback();
const inspectionOpen = ref(false);
// Keep the inspected board and viewport mounted after the first visit.
const inspectionLoaded = ref(false);
// User intent changes immediately; the visible surface follows only when drawable.
const inspectionVisible = ref(false);
const viewPending = computed(() => inspectionVisible.value !== inspectionOpen.value);
const showViewWait = ref(false);
watch(viewPending, (pending, _, cleanup) => {
  showViewWait.value = false;
  if (!pending) return;
  const timer = setTimeout(() => { showViewWait.value = true; }, 240);
  cleanup(() => clearTimeout(timer));
});
const generationTasks = new GenerationTasks(invoke);
const errorMsg = ref<string | null>(null);

const PART_TO_RUST: Record<PartName, string> = {
  base: "base",
  insert: "pcb_insert",
  cover: "top_cover",
  stencil_top: "stencil_top",
  stencil_bottom: "stencil_bottom",
};

const appMode = computed(() => store.config.appMode);
const sharedStencil = computed(() => sharedStencilSheetActive(store.config));
const bothJigSides = computed(() => exportsBothJigSides(store.config));
const separateJigs = computed(() => isSeparateJig(store.config));
const reversibleJig = computed(() => isReversibleJig(store.config));
const showFixturePreviewPicker = computed(() => bothJigSides.value && !(reversibleJig.value && activePart.value === 'insert'));
const photoSizeMismatch = computed(() => !!photoStore.reference && !photoStore.matchesSheet);
const placementStatus = computed(() => placementExportStatus(store, photoSizeMismatch.value, true));
const placementExportState = computed(() => placementExportStatus(store, photoSizeMismatch.value));
const placementPending = computed(() => (sharedStencil.value || bothJigSides.value) ? placementStatus.value !== 'ready'
  : placementStatus.value === 'photo-size-changed');
const placementWarnings = {
  incomplete: 'placement.incompleteExport', 'off-sheet': 'placement.offSheet', 'not-enough-grip': 'placement.notEnoughGrip',
  'orientation-mismatch': 'placement.orientationMismatch', 'pockets-overlap': 'placement.pocketsOverlap',
  'photo-size-changed': 'placement.photoSizeChanged',
} as const;
const placementPreviewHint = computed(() => {
  const status = placementStatus.value;
  return status === 'ready' || status === 'incomplete'
    ? (separateJigs.value ? 'jigPrinting.fixtureOffsetPending' : bothJigSides.value ? 'jigPrinting.offsetPending' : 'placement.previewPending') : placementWarnings[status];
});
const placementSetupTitle = computed(() => placementStatus.value === 'photo-size-changed' ? 'placement.setupPhotoReviewTitle'
  : placementStatus.value !== 'incomplete' ? 'placement.setupReviewTitle' : 'placement.setupTitle');
const placementSetupSlots = computed(() => (sharedStencil.value || (bothJigSides.value && !separateJigs.value) ? STENCIL_SIDES : [store.config.jigPrintSide]).map(side => ({
  side,
  label: side === 'top' ? 'placement.frontSlot' : 'placement.backSlot',
  confirmed: isValidPlacement(store.config.stencilPlacements[side]) && !store.stencilPlacementDrafts[side],
})));

// 数据就绪才渲染:治具模式需导入板框轮廓,钢网模式需导入焊盘;
// 否则不生成默认 demo,预览区只显示引导卡片
const hasData = computed(() =>
  appMode.value === "stencil"
    ? store.config.stencilPadsTop.length > 0 || store.config.stencilPadsBottom.length > 0
    : store.config.pcbOutlinePoints.length > 0
);
const canUseModel = computed(() => hasData.value && !store.gerberImporting && !props.choosingPanel
  && store.pythonDetected && !store.engineLoading);
const exportDisabled = computed(() => exporting.value || !canUseModel.value);
watch(hasData, ready => { if (!ready) inspectionOpen.value = false; });

// three.js 引用(shallowRef 避免响应式包装影响性能)
const scene = shallowRef<THREE.Scene | null>(null);
const camera = shallowRef<THREE.PerspectiveCamera | null>(null);
const renderer = shallowRef<THREE.WebGLRenderer | null>(null);
const controls = shallowRef<OrbitControls | null>(null);
const selectedView = ref<PreviewView | null>("iso");
let cameraMotion: ReturnType<typeof createPreviewCameraMotion> | null = null;
const cameraOffset = new THREE.Vector3();
let syncingCamera = false;

function cancelCameraMotion() {
  if (cameraMotion) selectedView.value = null;
  cameraMotion = null;
}

function onCameraInteraction() {
  if (!cameraMotion) return;
  // Stop at the visible pose when the user takes over an in-flight transition.
  cameraMotion = null;
  onCameraChange();
}

function onCameraChange() {
  if (syncingCamera) return;
  const view = selectedView.value;
  const cam = camera.value;
  const ctrl = controls.value;
  if (view && cam && ctrl && !cameraMotion && !matchesPreviewView(cameraOffset.copy(cam.position).sub(ctrl.target), view)) {
    selectedView.value = null;
  }
  invalidate();
}

// Clear the controller's remaining inertia through its public API, then put
// the camera back before rendering. A preset must start at the visible pose.
function settleCameraControls() {
  const cam = camera.value;
  const ctrl = controls.value;
  if (!cam || !ctrl) return;
  const position = cam.position.clone();
  const target = ctrl.target.clone();
  const damping = ctrl.enableDamping;
  syncingCamera = true;
  try {
    ctrl.enableDamping = false;
    ctrl.update();
    cam.position.copy(position);
    ctrl.target.copy(target);
    ctrl.update();
  } finally {
    ctrl.enableDamping = damping;
    syncingCamera = false;
  }
}

const currentMesh = shallowRef<THREE.Mesh | null>(null);
let currentMeshPart: PartName | null = null;
const displayedPartHashes = new Map<PartName, string>();
let framedBoardOutline: typeof store.config.pcbOutlinePoints | null = null;
const currentAssembly = shallowRef<THREE.Group | null>(null);
const slotLabel = shallowRef<{ side: JigPrintSide; x: number; y: number } | null>(null);
const slotLabelLayer = ref<HTMLElement | null>(null);
const slotBadge = ref<HTMLElement | null>(null);
const badgeBounds = { left: 0, top: 0, right: 0, bottom: 0 };
const badgeSize = { width: 0, height: 0 };
let badgePosition = { left: NaN, top: NaN };
const hoveredSlot = ref<JigPrintSide | null>(null);
const selectedSlot = ref<JigPrintSide | null>(null);
const slotPoint = new THREE.Vector3();
const slotNdc = new THREE.Vector2();
const slotRaycaster = new THREE.Raycaster();
const pickSharedSlot = createSharedSlotPicker();
const slotPress = trackSlotPress();
let slotPointer: SlotPointerPoint | null = null;
let slotHoverFrame: number | null = null;
const confirmedAssemblyPositions = computed(() => sharedStencil.value && !placementPending.value
  ? store.config.stencilPlacements : undefined);
const explosionPercent = ref(0);
const showAssemblyPcb = ref(true);
const showAssemblyStencil = ref(true);
const inspectRelief = ref(false);
let assemblyFading = false;
const hasRelief = computed(() => sharedStencil.value
  ? store.config.componentReliefEnabled && STENCIL_SIDES.some(side => store.config.componentReliefRegions[side].length > 0)
  : activeReliefRegions(store.config).length > 0);
watch(hasRelief, visible => { if (!visible) inspectRelief.value = false; });
watch(inspectRelief, enabled => {
  if (currentAssembly.value) setJigReliefInspection(currentAssembly.value, enabled);
  invalidate();
});
watch([showAssemblyPcb, showAssemblyStencil], () => {
  if (!currentAssembly.value) return;
  assemblyFading = animateJigVisibility(currentAssembly.value, showAssemblyPcb.value,
    showAssemblyStencil.value, performance.now());
  invalidate();
});
let displayedExplosion = 0;
let explosionReset: { from: number; start: number; duration: number } | null = null;

function scrubExplosion(value: number | number[]) {
  if (typeof value !== 'number') return;
  explosionReset = null;
  explosionPercent.value = value;
  invalidate();
}

function resetExplosion() {
  if (explosionReset || explosionPercent.value === 0) return;
  const from = explosionPercent.value;
  explosionReset = { from, start: performance.now(), duration: 140 + from * 1.2 };
  invalidate();
}
const hasPreview = computed(() => !!currentMesh.value || !!currentAssembly.value);
// A parameter refresh keeps the displayed mesh usable until its replacement arrives.
const showModelTools = computed(() => hasData.value && hasPreview.value);
const sceneError = ref<string | null>(null);
const previewState = computed(() => {
  if (props.choosingPanel) return 'panel';
  if (store.gerberImporting) return 'parsing';
  if (!hasData.value) return 'empty';
  if (store.engineLoading) return 'checking';
  if (!store.pythonDetected) return 'unavailable';
  if (placementPending.value) return 'placement-pending';
  if (sceneError.value || errorMsg.value) return 'error';
  // The file is already imported during the debounce before the first mesh.
  return loading.value || !hasPreview.value ? 'rendering' : 'ready';
});
const showSharedSlots = computed(() => activePart.value === 'assembly' && !!currentAssembly.value && sharedStencil.value
  && previewState.value === 'ready' && !inspectionOpen.value && !inspectionVisible.value);
watch(showSharedSlots, enabled => { if (!enabled) clearSlotInteraction(); }, { flush: 'sync' });

function dropGerber(event: DragEvent) {
  const file = event.dataTransfer?.files[0];
  if (file && previewState.value === 'empty') emit('dropGerber', file);
}
const animationId = ref<number | null>(null);

// STL 字节缓存:key 是 part 名称(insert/cover/base),value 是 {bytes, paramsHash, geometry?}
// 切换 tab 时如果参数没变,直接用缓存的 bytes 跳过 Python 调用
// bytes 是 ArrayBuffer(Rust 端 tauri::ipc::Response 二进制通道,避免 JSON 数字数组膨胀)
// geometry 是解析后的 BufferGeometry(切 tab 复用,零解析开销);整体替换写入,用 shallowRef
const stlCache = shallowRef<Record<string, StlCacheEntry<THREE.BufferGeometry>>>({});
let disposed = false;
let cacheGeneration = 0;
let pcbEnvironment: THREE.WebGLRenderTarget | null = null;

const { hash: paramsHash, params: buildScadParams, partHash } = createPreviewParameterCache(() => store.config);
let ignoreNextModeGeometry = false;
let inspectionWarmupTimer: number | null = null;
function scheduleInspectionWarmup() {
  if (inspectionWarmupTimer !== null) window.clearTimeout(inspectionWarmupTimer);
  inspectionWarmupTimer = null;
  if (appMode.value !== 'stencil' || inspectionLoaded.value) return;
  // Warm the small 2D editor chunk after the mode settles. The first click
  // then mounts an already parsed component instead of competing with the
  // mode animation and the first stencil mesh.
  inspectionWarmupTimer = window.setTimeout(() => {
    inspectionWarmupTimer = null;
    void import('./StencilInspection.vue');
  }, 900);
}
// A mesh remains valid while the next generation is building, even if its
// cache entry has already been replaced. Release only after scene replacement.
const retiredGeometry = new Set<THREE.BufferGeometry>();
function releaseGeometry(geometry: THREE.BufferGeometry) {
  if (currentMesh.value?.geometry === geometry) retiredGeometry.add(geometry);
  else geometry.dispose();
}

function initThreeScene() {
  if (!canvasEl.value) return;

  const canvas = canvasEl.value;
  const container = canvas.parentElement!;
  const w = Math.max(1, container.clientWidth);
  const h = Math.max(1, container.clientHeight);

  const s = new THREE.Scene();
  // 背景交由 CSS 径向渐变(renderer alpha),场景只负责模型与网格

  // 相机:斜俯视(参考 Dream_maker 风格,约 30° 俯视,既看布局又看高度)
  const cam = new THREE.PerspectiveCamera(45, w / h, 0.1, 5000);
  cam.position.set(120, 80, 150);  // X 远, Y 中, Z 中 = 倾斜俯视
  cam.lookAt(0, 0, 0);

  const pixelRatio = previewPixelRatio();
  const r = new THREE.WebGLRenderer({ canvas, antialias: previewAntialias(), alpha: true });
  // Reading shader logs forces a synchronous link on the UI thread.
  r.debug.checkShaderErrors = import.meta.env.DEV;
  // Let CSS own the display size; only the drawing buffer needs resizing.
  // HiDPI 屏采用按设备能力计算的上限:小型 Mac 优先保住交互帧率,
  // CSS 尺寸与模型精度不变。
  r.setDrawingBufferSize(w, h, pixelRatio);

  // 灯光
  s.add(new THREE.AmbientLight(0xffffff, 0.6));
  const dirLight = new THREE.DirectionalLight(0xffffff, 0.9);
  dirLight.position.set(100, 200, 100);
  s.add(dirLight);
  const dirLight2 = new THREE.DirectionalLight(0xffffff, 0.4);
  dirLight2.position.set(-100, 50, -100);
  s.add(dirLight2);

  // 坐标轴
  const axesHelper = new THREE.AxesHelper(30);
  axesHelper.userData.classicColors = (axesHelper.geometry.getAttribute('color').array as Float32Array).slice();
  if (ui.skin === 'sakura') axesHelper.setColors(
    modelPalette.value.measurement.direct, modelPalette.value.measurement.horizontal, modelPalette.value.measurement.vertical,
  );
  s.add(axesHelper);

  // 网格地板(颜色随主题)
  const gridHelper = new THREE.GridHelper(
    400, 20,
    ui.resolvedTheme === "dark" ? 0x5C5C5F : 0x737373,
    ui.resolvedTheme === "dark" ? 0x3A3A3D : 0xD4D4D4,
  );
  s.add(gridHelper);

  // 控制器(支持自动旋转)
  const ctrl = new OrbitControls(cam, canvas);
  ctrl.enableDamping = true;
  ctrl.dampingFactor = 0.08;
  ctrl.autoRotate = false;
  ctrl.autoRotateSpeed = 0.8;
  // 相机变化(拖拽/惯性)时唤醒渲染循环
  ctrl.addEventListener("change", onCameraChange);
  ctrl.addEventListener("start", onCameraInteraction);

  scene.value = s;
  camera.value = cam;
  renderer.value = r;
  controls.value = ctrl;

  invalidate();
}

// 按需渲染:静止时不画也不跑 RAF(暂停动画循环,空闲零 CPU),
// 场景变化(invalidate)或相机运动(update 返回 true)时再唤醒
let needsRender = true;

let parameterSettle: {
  start: number;
  materials: THREE.MeshStandardMaterial[];
  opacity: (amount: number) => void;
} | null = null;

function settleParameterUpdate(materials: THREE.MeshStandardMaterial[], opacity: (amount: number) => void) {
  if (!materials.length) return;
  for (const material of materials) material.emissive.copy(material.color);
  const start = performance.now();
  parameterSettle = { start, materials, opacity };
  advanceParameterSettle(start);
}

function finishParameterSettle() {
  if (!parameterSettle) return;
  for (const material of parameterSettle.materials) {
    material.emissive.setHex(0);
    material.emissiveIntensity = 1;
  }
  parameterSettle.opacity(1);
  parameterSettle = null;
  invalidate();
}

function advanceParameterSettle(now: number) {
  if (!parameterSettle) return;
  const elapsed = Math.max(0, now - parameterSettle.start);
  if (elapsed >= 240) {
    finishParameterSettle();
  } else {
    // The new geometry is already interactive. Only its surface settles;
    // there's no overlapping stale mesh, camera jump, or extra CAD work.
    const light = 0.3 * (1 - elapsed / 240) ** 2;
    for (const material of parameterSettle.materials) material.emissiveIntensity = light;
    parameterSettle.opacity(1 - 0.14 * (1 - Math.min(1, elapsed / 140)) ** 2);
  }
  needsRender = true;
}

function invalidate() {
  if (disposed) return;
  needsRender = true;
  if (animationId.value === null) animationId.value = requestAnimationFrame(animate);
}

function animate(now: number) {
  if (disposed || !scene.value || !camera.value || !renderer.value) {
    animationId.value = null;
    return;
  }
  if (cameraMotion && controls.value) {
    const continuing = cameraMotion.sample(now, cameraOffset, controls.value.target);
    camera.value.position.copy(controls.value.target).add(cameraOffset);
    if (!continuing) cameraMotion = null;
    needsRender = true;
  }
  if (explosionReset) {
    const { from, start, duration } = explosionReset;
    const t = currentAssembly.value && activePart.value === 'assembly' && !inspectionOpen.value
      ? THREE.MathUtils.clamp((now - start) / duration, 0, 1) : 1;
    explosionPercent.value = from * (1 - t) ** 2 * (1 + 2 * t);
    if (t === 1) explosionReset = null;
  }
  if (currentAssembly.value && displayedExplosion !== explosionPercent.value / 100) {
    displayedExplosion = explosionPercent.value / 100;
    setJigExplosion(currentAssembly.value, displayedExplosion);
    needsRender = true;
  }
  if (assemblyFading && currentAssembly.value) {
    assemblyFading = stepJigVisibility(currentAssembly.value, now);
    needsRender = true;
  }
  advanceParameterSettle(now);
  const moved = controls.value ? controls.value.update() : false;
  if (moved || needsRender) {
    needsRender = false;
    renderer.value.render(scene.value, camera.value);
    // 相机或场景变化后重投影测量标签,保证文字始终贴住测量线
    if (measureTags.value.length) updateMeasureTags();
    if (showSharedSlots.value) updateSlotLabel();
  }
  // controls.update() can invalidate this frame; schedule only once, after drawing.
  animationId.value = moved || needsRender || explosionReset || cameraMotion || assemblyFading || parameterSettle
    ? requestAnimationFrame(animate) : null;
}

function disposeMesh() {
  parameterSettle = null; // Its materials are being disposed below.
  assemblyFading = false;
  displayedPartHashes.clear();
  clearMeasure();
  resetTopology();
  if (currentAssembly.value) {
    scene.value?.remove(currentAssembly.value);
    disposeJigAssembly(currentAssembly.value);
    currentAssembly.value = null;
    invalidate();
  }
  if (currentMesh.value) {
    scene.value?.remove(currentMesh.value);
    // geometry 由 stlCache 持有(切 tab 时复用),不在此释放
    if (Array.isArray(currentMesh.value.material)) {
      currentMesh.value.material.forEach((m) => m.dispose());
    } else {
      currentMesh.value.material.dispose();
    }
    currentMesh.value = null;
    currentMeshPart = null;
    retiredGeometry.forEach(geometry => geometry.dispose());
    retiredGeometry.clear();
    invalidate();
  }
}

// 渲染序号:切 tab / 参数变化后,丢弃仍在途的旧请求结果,防止旧模型覆盖新 tab
let renderSeq = 0;

async function renderCurrent(force = false, parameterUpdate = false): Promise<boolean> {
  if (disposed || inspectionOpen.value) return false;
  // A tab switch or return to 3D renders immediately. Consume an older
  // parameter debounce so it cannot cancel and restart this same request.
  if (renderTimer !== null) window.clearTimeout(renderTimer);
  renderTimer = null;
  cancelPreviewTasks(["preview"]);
  if (!scene.value || !store.pythonDetected) {
    errorMsg.value = null; // The engine status overlay owns checking and failure feedback.
    return false;
  }

  // 未导入数据:不渲染 demo,清掉旧模型让引导卡片显示
  if (!hasData.value || placementPending.value) {
    ++renderSeq; // 让在途的旧渲染结果作废
    disposeMesh();
    loading.value = false;
    errorMsg.value = null;
    return false;
  }

  const seq = ++renderSeq;
  const generation = cacheGeneration;
  const partName = activePart.value; // 捕获请求发起时的部件,await 后不再读响应式值

  // 查缓存:同 part + 同 params → 直接用缓存 bytes,跳过 Python 调用
  const cached = partName === "assembly" ? undefined : stlCache.value[partName];
  const hash = paramsHash();
  if ((partName === 'stencil_top' || partName === 'stencil_bottom') && ui.stencilFabricationMode === 'laser') {
    loading.value = true;
    errorMsg.value = null;
    try {
      const params = buildScadParams();
      const inspection = await generationTasks.run<ApertureInspection>(
        'inspect_stencil', {
          params: { ...previewPartParams(params, partName), laser_cutting: true },
          part: PART_TO_RUST[partName],
        }, 'preview');
      if (seq !== renderSeq || generation !== cacheGeneration || activePart.value !== partName || ui.stencilFabricationMode !== 'laser') return false;
      const width = Number(params.pcb_size_x ?? store.config.pcbSizeX) + LASER_PREVIEW_SHEET_MARGIN * 2;
      const height = Number(params.pcb_size_y ?? store.config.pcbSizeY) + LASER_PREVIEW_SHEET_MARGIN * 2;
      const geometry = createLaserStencilPreviewGeometry(inspection.sheet?.openings ?? inspection.openings,
        width, height, store.config.stencilThickness, inspection.sheet?.outline);
      applyStlToMesh(geometry, `laser:${hash}`, parameterUpdate);
      loading.value = false;
      schedulePreload();
      return true;
    } catch (e) {
      if (seq === renderSeq && !isGenerationCancelled(e)) {
        errorMsg.value = t("preview.renderFailed", { msg: e instanceof Error ? e.message : String(e) });
      }
      return false;
    } finally {
      if (seq === renderSeq) loading.value = false;
    }
  }
  if (!force && cached && cached.paramsHash === partHash(partName)) {
    const geometry = getOrParseGeometry(partName, cached.bytes, cached.paramsHash);
    // Parameters for another part can change while this mesh stays valid.
    // Keep its material, topology and measurements until its own geometry changes.
    if (currentMeshPart !== partName || currentMesh.value?.geometry !== geometry || currentAssembly.value
      || framedBoardOutline !== store.config.pcbOutlinePoints) {
      applyStlToMesh(geometry, cached.paramsHash, parameterUpdate);
    }
    // 接管 loading:本次渲染已同步完成,而在途的旧请求(seq 已过期)
    // 的 finally 不会清 loading —— 不接管会永久转圈
    loading.value = false;
    errorMsg.value = null;
    schedulePreload();
    return true;
  }

  loading.value = true;
  errorMsg.value = null;
  let rendered = false;

  try {
    const parts = partName === "assembly" ? JIG_PARTS : [partName];
    const params = buildScadParams();
    // Sequential generation keeps the Python worker responsive and shares any
    // in-flight preload rather than generating the same part a second time.
    for (const part of parts) {
      await ensurePart(part, generation, params, force);
      if (placementPending.value || !canCacheResult(hash, generation) || seq !== renderSeq || activePart.value !== partName) return false;
    }
    if (partName === "assembly") {
      applyAssembly(parameterUpdate);
    } else {
      const { bytes, paramsHash: partKey } = stlCache.value[partName];
      applyStlToMesh(getOrParseGeometry(partName, bytes, partKey), partKey, parameterUpdate);
    }
    rendered = true;
  } catch (e) {
    if (seq === renderSeq && !isGenerationCancelled(e)) {
      errorMsg.value = t("preview.renderFailed", { msg: e instanceof Error ? e.message : String(e) });
    }
  } finally {
    if (seq === renderSeq) {
      loading.value = false;
      if (rendered) schedulePreload();
    }
  }
  return rendered;
}

// 解析 STL 为 BufferGeometry;同 hash 已解析过则直接复用(切 tab 零解析、瞬间上屏)
function getOrParseGeometry(partName: string, bytes: ArrayBuffer, hash: string): THREE.BufferGeometry {
  const entry = stlCache.value[partName];
  if (entry && entry.paramsHash === hash && entry.geometry) return entry.geometry;
  const geometry = new STLLoader().parse(bytes);
  // Preserve the common CAD origin for assembly. Single-part display is
  // centered by its Mesh transform instead of mutating the cached geometry.
  geometry.computeVertexNormals();
  if (entry && entry.paramsHash === hash) entry.geometry = geometry;
  return geometry;
}

// 写入/覆盖部件缓存;hash 变化时释放旧 geometry 防显存泄漏
function cachePart(partName: string, bytes: ArrayBuffer, hash: string, replaceSameHash = false) {
  stlCache.value = cacheStlPart(stlCache.value, partName, bytes, hash, replaceSameHash, releaseGeometry);
}

function canCacheResult(hash: string, generation: number) {
  return !disposed && generation === cacheGeneration && store.pythonDetected && hasData.value && paramsHash() === hash;
}

const pendingParts = new Map<string, { promise: Promise<void>; kind: "preview" | "preload" }>();
function cancelPreviewTasks(kinds: Array<"preview" | "preload" | "metrics">, interrupt = false) {
  generationTasks.cancel(kinds, interrupt);
  for (const [key, pending] of pendingParts) {
    if (kinds.includes(pending.kind)) pendingParts.delete(key);
  }
}

function ensurePart(part: PartName, generation: number, params: ReturnType<typeof buildScadParams>, force = false, background = false) {
  const hash = partHash(part, params);
  const key = `${generation}:${hash}:${part}`;
  const pending = pendingParts.get(key);
  if (pending) return pending.promise;
  if (!force && stlCache.value[part]?.paramsHash === hash) return Promise.resolve();
  const kind = background ? "preload" : "preview";
  const request = generationTasks.run<ArrayBuffer>("generate_stl", { params: previewPartParams(params, part), part: PART_TO_RUST[part] }, kind).then(bytes => {
    if (!disposed && generation === cacheGeneration && store.pythonDetected && hasData.value && partHash(part) === hash) cachePart(part, bytes, hash, force);
  }).finally(() => {
    if (pendingParts.get(key)?.promise === request) pendingParts.delete(key);
  });
  pendingParts.set(key, { promise: request, kind });
  return request;
}

function framePreviewObject(object: THREE.Object3D, resetView = false, smooth = false) {
  const cam = camera.value;
  const ctrl = controls.value;
  if (!cam || !ctrl) return;
  const box = new THREE.Box3().setFromObject(object);
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
  if (!Number.isFinite(radius) || radius <= 0) return;
  const view = selectedView.value;
  cancelCameraMotion();
  settleCameraControls();
  const direction = resetView ? new THREE.Vector3(120, 80, 150) : cam.position.clone().sub(ctrl.target);
  if (direction.lengthSq() < Number.EPSILON) direction.set(120, 80, 150);
  const center = box.getCenter(new THREE.Vector3());
  const halfFov = Math.atan(Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)) * Math.min(cam.aspect, 1));
  const distance = radius / Math.sin(halfFov) * 1.12;
  const offset = direction.normalize().multiplyScalar(distance);
  if (smooth) {
    cameraMotion = createPreviewFramingMotion(cam.position.clone().sub(ctrl.target), offset,
      ctrl.target, center, performance.now());
  } else {
    ctrl.target.copy(center);
    cam.position.copy(center).add(offset);
  }
  // Narrow windows can need a distant camera even for a supported board size.
  cam.far = Math.max(5000, distance + radius * 2,
    smooth ? cam.position.distanceTo(ctrl.target) + ctrl.target.distanceTo(center) + radius * 2 : 0);
  cam.updateProjectionMatrix();
  selectedView.value = resetView ? 'iso' : view;
  ctrl.update();
  framedBoardOutline = store.config.pcbOutlinePoints;
}

function pickSlotAt([x, y]: SlotPointerPoint): JigPrintSide | null {
  const cam = camera.value, canvas = canvasEl.value;
  const assembly = currentAssembly.value;
  if (!showSharedSlots.value || !cam || !canvas || !assembly) return null;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height || x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
  const guides = assembly.getObjectByName(SLOT_GUIDES);
  if (!guides) return null;
  slotNdc.set((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
  cam.updateMatrixWorld();
  slotRaycaster.setFromCamera(slotNdc, cam);
  return pickSharedSlot(guides, slotRaycaster, assembly);
}

function slotLabelKey(side: JigPrintSide) {
  return side === 'top' ? 'placement.frontSlot' : 'placement.backSlot';
}

function updateSlotLabel() {
  if (slotHoverFrame !== null) cancelAnimationFrame(slotHoverFrame);
  slotHoverFrame = null;
  hoveredSlot.value = showSharedSlots.value && slotPointer ? pickSlotAt(slotPointer) : null;
  const side = slotBadgeSide(selectedSlot.value, hoveredSlot.value);
  const cam = camera.value, canvas = canvasEl.value;
  const guides = showSharedSlots.value && side ? currentAssembly.value?.getObjectByName(SLOT_GUIDES) : undefined;
  const slot = guides?.getObjectByName(`pcb-slot-${side}`);
  if (!side || !slot?.visible || !cam || !canvas) { slotLabel.value = null; return; }
  slotPoint.copy(slot.userData.anchor).applyMatrix4(slot.matrixWorld).project(cam);
  if (Math.abs(slotPoint.x) > 1 || Math.abs(slotPoint.y) > 1 || Math.abs(slotPoint.z) > 1) { slotLabel.value = null; return; }
  const x = Math.round((slotPoint.x + 1) * .5 * canvas.clientWidth);
  const y = Math.round((1 - slotPoint.y) * .5 * canvas.clientHeight);
  const last = slotLabel.value;
  if (last?.side !== side || last.x !== x || last.y !== y) slotLabel.value = { side, x, y };
}

// The badge is in the visible overlay, while the 3D canvas starts halfway
// into the sidebar inset. Measure only when layout or the badge text changes.
function positionSlotBadge() {
  const label = slotLabel.value, badge = slotBadge.value;
  if (!label || !badge || !badgeSize.width) return;
  const placement = layoutSlotBadge(label.x, label.y, badgeSize, badgeBounds);
  const left = placement.left - badgeBounds.left, top = placement.top - badgeBounds.top;
  if (badgePosition.left === left && badgePosition.top === top) return;
  badgePosition = { left, top };
  badge.style.left = `${left}px`;
  badge.style.top = `${top}px`;
}
watch([slotLabelLayer, slotBadge], ([layer, badge], _, onCleanup) => {
  const canvas = canvasEl.value;
  if (!layer || !badge || !canvas) return;
  badgePosition = { left: NaN, top: NaN };
  const measure = () => {
    const visible = layer.getBoundingClientRect(), sceneRect = canvas.getBoundingClientRect();
    badgeBounds.left = visible.left - sceneRect.left;
    badgeBounds.right = visible.right - sceneRect.left;
    badgeBounds.top = visible.top - sceneRect.top;
    badgeBounds.bottom = visible.bottom - sceneRect.top;
    const label = badge.getBoundingClientRect();
    badgeSize.width = label.width;
    badgeSize.height = label.height;
    positionSlotBadge();
  };
  measure();
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  observer?.observe(layer);
  observer?.observe(badge);
  onCleanup(() => observer?.disconnect());
}, { flush: 'post' });
watch(slotLabel, positionSlotBadge, { flush: 'post' });

function clearSlotInteraction() {
  slotPress.cancel();
  slotPointer = null;
  hoveredSlot.value = null;
  selectedSlot.value = null;
  slotLabel.value = null;
  if (slotHoverFrame !== null) cancelAnimationFrame(slotHoverFrame);
  slotHoverFrame = null;
}

function setSlotPointer(point: SlotPointerPoint | null) {
  if (!point && !slotPointer) return;
  slotPointer = point;
  // Hover updates an HTML label without redrawing the WebGL scene.
  if (slotHoverFrame === null) slotHoverFrame = requestAnimationFrame(updateSlotLabel);
}

function onViewportPointerDown(e: PointerEvent) {
  onCanvasPointerDown(e);
  if (!showSharedSlots.value) return;
  slotPress.down(e);
  setSlotPointer(null);
}
function onViewportPointerMove(e: PointerEvent) {
  onCanvasPointerMove(e);
  if (!showSharedSlots.value) return;
  slotPress.move(e);
  setSlotPointer(e.isPrimary && e.buttons === 0 && e.pointerType !== 'touch' ? [e.clientX, e.clientY] : null);
}
function onViewportPointerUp(e: PointerEvent) {
  onCanvasPointerUp(e);
  if (!showSharedSlots.value) return;
  const clicked = slotPress.up(e);
  if (!clicked) return;
  selectedSlot.value = pickSlotAt(clicked);
  if (!selectedSlot.value) slotPointer = null;
  else if (e.pointerType !== 'touch') slotPointer = clicked;
  updateSlotLabel();
}
function onViewportPointerLeave() {
  onCanvasPointerLeave();
  slotPress.cancel();
  setSlotPointer(null);
}
function onSlotKeyDown(e: KeyboardEvent) {
  if (!showSharedSlots.value || e.altKey || e.ctrlKey || e.metaKey) return;
  const side = e.key === '1' ? 'top' : e.key === '2' ? 'bottom' : null;
  if (!side && e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  slotPointer = null;
  selectedSlot.value = side;
  updateSlotLabel();
}

function ensurePcbEnvironment() {
  if (!pcbEnvironment && renderer.value) pcbEnvironment = createPreviewEnvironment(renderer.value);
}

// The first assembly view used to link all its shaders inside one frame and
// freeze the window. Link them in parallel while the engine is still starting,
// and keep the materials alive so returning to the tab never links again.
let assemblyWarmup: THREE.Group[] = [];
let assemblyWarmupTimer: number | null = null;
let assemblyWarmupStarted = false;
function scheduleAssemblyWarmup() {
  if (assemblyWarmupStarted || assemblyWarmupTimer !== null || appMode.value !== 'jig') return;
  assemblyWarmupTimer = window.setTimeout(() => {
    assemblyWarmupTimer = null;
    assemblyWarmupStarted = true;
    // A failed warm-up only means the shaders link on first use, as before.
    warmAssembly().catch(error => console.warn('[preview] shader warm-up failed:', error));
  }, 400);
}

async function warmAssembly() {
  const target = renderer.value;
  if (!target || !scene.value || !camera.value) return;
  const cancelled = () => disposed;
  if (!pcbEnvironment) {
    const environment = await warmPreviewEnvironment(target, cancelled);
    // Opening the assembly meanwhile already created one synchronously.
    if (disposed || pcbEnvironment) environment?.dispose();
    else pcbEnvironment = environment;
  }
  if (disposed || !scene.value || !camera.value) return;
  assemblyWarmup = buildAssemblyShaderWarmup(pcbEnvironment?.texture ?? null, modelPalette.value);
  for (const group of assemblyWarmup) {
    if (disposed || !await linkShaders(target, group, camera.value, cancelled, scene.value)) return;
  }
}

function applyAssembly(parameterUpdate: boolean) {
  ensurePcbEnvironment();
  const placement = activeBoardPlacement(store.config);
  const group = buildJigAssembly({
    insert: getOrParseGeometry("insert", stlCache.value.insert.bytes, stlCache.value.insert.paramsHash),
    base: getOrParseGeometry("base", stlCache.value.base.bytes, stlCache.value.base.paramsHash),
    cover: getOrParseGeometry("cover", stlCache.value.cover.bytes, stlCache.value.cover.paramsHash),
  }, { ...store.config, insertHeight: effectiveInsertHeight(store.config),
    jigPrintSide: effectiveJigPrintSide(store.config),
    placement,
    sharedPositions: confirmedAssemblyPositions.value,
    screwPositions: store.screwPositions, environmentMap: pcbEnvironment?.texture, palette: modelPalette.value });
  const sameBoard = framedBoardOutline === store.config.pcbOutlinePoints;
  const smoothFraming = sameBoard && !!(currentMesh.value || currentAssembly.value);
  const previous = sameBoard ? currentAssembly.value : null;
  const entering = !previous;
  const changed = parameterUpdate && previous && !store.gerberImporting
    ? JIG_PARTS.filter(part => displayedPartHashes.get(part) !== stlCache.value[part].paramsHash) : [];
  const continueFade = previous ? inheritJigVisibility(group, previous) : false;
  if (!previous) setJigVisibility(group, showAssemblyPcb.value, showAssemblyStencil.value);
  setJigReliefInspection(group, inspectRelief.value);
  setMeasureMode(false);
  disposeMesh();
  scene.value?.add(group);
  currentAssembly.value = group;
  assemblyFading = continueFade;
  for (const part of JIG_PARTS) displayedPartHashes.set(part, stlCache.value[part].paramsHash);
  displayedExplosion = explosionPercent.value / 100;
  if (entering && camera.value && controls.value) {
    // Frame the full travel once, so dragging never moves the camera or clips
    // the raised screws. Keep the user's orbit/zoom on parameter refreshes.
    setJigExplosion(group, 1);
    framePreviewObject(group, true, smoothFraming);
  }
  setJigExplosion(group, displayedExplosion);
  if (changed.length) {
    const materials = changed.map(part => (group.getObjectByName(part) as THREE.Mesh<
      THREE.BufferGeometry, THREE.MeshStandardMaterial>).material);
    settleParameterUpdate(materials, amount => setJigPartsOpacity(group, changed, amount));
  }
  invalidate();
}

// 把 geometry 应用到 mesh(独立函数,缓存命中时直接用)
function applyStlToMesh(geometry: THREE.BufferGeometry, hash: string, parameterUpdate: boolean) {
  const smoothFraming = framedBoardOutline === store.config.pcbOutlinePoints
    && !!(currentMesh.value || currentAssembly.value);
  const entering = !currentMesh.value || currentMeshPart !== activePart.value
    || framedBoardOutline !== store.config.pcbOutlinePoints;
  const part = activePart.value;
  const changed = parameterUpdate && !entering && !store.gerberImporting && part !== 'assembly'
    && displayedPartHashes.get(part) !== hash;
  // Single parts, assembly materials, and their legends share one palette.
  const palette = modelPalette.value;
  const color = activePart.value === 'assembly' ? palette.assembly : palette.parts[activePart.value];
  const material = new THREE.MeshStandardMaterial({
    color,
    metalness: palette.plastic.metalness,
    roughness: ui.skin === 'classic' ? 0.7 : palette.plastic.roughness,
  });

  const mesh = new THREE.Mesh(geometry, material);
  // 让模型坐在地板上
  geometry.computeBoundingBox();
  if (geometry.boundingBox) {
    const center = geometry.boundingBox.getCenter(new THREE.Vector3());
    mesh.position.x = -center.x;
    mesh.position.z = -center.z;
    mesh.position.y = -geometry.boundingBox.min.y;
  }

  disposeMesh();
  if (scene.value) scene.value.add(mesh);
  currentMesh.value = mesh;
  currentMeshPart = part === 'assembly' ? null : part;
  if (currentMeshPart) displayedPartHashes.set(currentMeshPart, hash);
  if (entering) framePreviewObject(mesh, false, smoothFraming);
  if (changed) {
    settleParameterUpdate([material], amount => {
      const transparent = amount < 1;
      if (material.transparent !== transparent) {
        material.transparent = transparent;
        material.needsUpdate = true;
      }
      material.opacity = amount;
      material.depthWrite = !transparent;
    });
  }
  resetTopology(); // 新几何 → 拓扑缓存与测量状态作废
  invalidate();
}

// ---------------------------------------------------------------------------
// 测量工具(按 PrusaSlicer/Bambu Studio 的 Measure gizmo 源码实现):
// - 几何识别:三角面按"法向相同 + 共边"聚成平面簇(BFS,法向分量差<0.001),
//   簇边界=可选的"边"(共线段合并成整条);边界闭环拟合成圆=孔缘"圆"特征;
//   悬停命中三角面 → 整个平面高亮,靠近边界 → 选边,靠近顶点 → 选顶点
// - 选择状态机(同 Bambu):点击同一特征=取消;两个都选时点第 1 个=第 2 个提升为第 1 个;
//   点新特征=替换第 2 个;面板上每个选中对象可单独 ✕ 删除后重选
// - 点-点测量画三色直角三角形:直线(绿)/水平(琥珀)/垂直(蓝);
//   点-边/点-面画垂线;边-边画公垂线段;其余组合在面板给数值
// ---------------------------------------------------------------------------
const MEASURE_HOVER_OPACITY = 0.45;

// 可选特征:顶点 / 边(共线合并后的整条) / 圆(孔缘) / 平面(共面簇)
interface MeasureFeature {
  kind: "point" | "edge" | "circle" | "plane";
  id: string;              // 特征唯一 id(判"同一特征"用)
  // point
  pos?: THREE.Vector3;
  // edge:整条边的端点(通常 2 个;共线合并后仍是直线段)
  edgePts?: THREE.Vector3[];
  // circle
  center?: THREE.Vector3;
  radius?: number;
  circlePts?: THREE.Vector3[]; // 闭环采样点(画环用)
  // plane
  planeTris?: Float32Array;     // 簇三角形的扁平顶点(画高亮叠层用,世界坐标)
  planeOutline?: THREE.Vector3[]; // 簇边界顶点序列(画轮廓用)
  planeNormal?: THREE.Vector3;
  planeArea?: number;
}

// 三色距离线配色:直线/水平/垂直各一种颜色(同拓竹)
type MeasureColorKey = "direct" | "horizontal" | "vertical";

// 面板中的测量结果行
interface MeasureRow {
  label: string;
  value: string;
}

// 锚定标签:挂在某条测量线的中点,随相机投影移动
interface MeasureLabel {
  id: string;
  text: string;
  kind: MeasureColorKey;
  anchorWorld: THREE.Vector3;
  x: number; y: number;
}

const measureMode = ref(false);
const measureButton = ref<HTMLButtonElement | null>(null);
// 两个选中特征 + 各自的面板行(类型徽标 + 几何信息)
const selA = shallowRef<MeasureFeature | null>(null);
const selB = shallowRef<MeasureFeature | null>(null);
let hoverFeature: MeasureFeature | null = null;
const measureRows = ref<MeasureRow[]>([]);
const measureTags = ref<MeasureLabel[]>([]);
const measureGroup = shallowRef<THREE.Group | null>(null);

// 特征的面板描述(类型名 + 几何信息行)
function featureKindLabel(f: MeasureFeature): string {
  switch (f.kind) {
    case "point": return t("preview.measurePoint");
    case "edge": return t("preview.measureEdge");
    case "circle": return t("preview.measureCircle");
    default: return t("preview.measurePlane");
  }
}
function featureInfo(f: MeasureFeature): string {
  switch (f.kind) {
    case "point":
      return `X ${fmtMm(f.pos!.x)} · Y ${fmtMm(f.pos!.y)} · Z ${fmtMm(f.pos!.z)}`;
    case "edge":
      return `${t("preview.measureLength")} ${fmtMm(edgeLength(f))} mm`;
    case "circle":
      return `Ø ${fmtMm(f.radius! * 2)} mm · R ${fmtMm(f.radius!)} mm`;
    default:
      return `${t("preview.measureArea")} ${fmtMm(f.planeArea!)} mm²`;
  }
}
function edgeLength(f: MeasureFeature): number {
  const p = f.edgePts!;
  return p[0].distanceTo(p[p.length - 1]);
}

// 每种颜色的成套材质(实线/虚线/实心球/半透明球),懒创建,clearMeasure 统一释放
interface MeasureMatSet {
  dot: THREE.MeshBasicMaterial;
  dotDim: THREE.MeshBasicMaterial;
  line: THREE.LineBasicMaterial;
  dash: THREE.LineDashedMaterial;
  overlay: THREE.MeshBasicMaterial;      // 平面高亮叠层(半透明)
  overlayDim: THREE.MeshBasicMaterial;   // 悬停平面叠层(更淡)
}
let measureMats: Record<MeasureColorKey, MeasureMatSet> | null = null;

function makeMeasureMatSet(color: number, span: number): MeasureMatSet {
  return {
    dot: new THREE.MeshBasicMaterial({ color }),
    dotDim: new THREE.MeshBasicMaterial({ color, transparent: true, opacity: MEASURE_HOVER_OPACITY }),
    line: new THREE.LineBasicMaterial({ color }),
    dash: new THREE.LineDashedMaterial({
      color,
      dashSize: Math.max(span * 0.008, 0.8),
      gapSize: Math.max(span * 0.006, 0.6),
    }),
    overlay: new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.32,
      side: THREE.DoubleSide, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    }),
    overlayDim: new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.16,
      side: THREE.DoubleSide, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    }),
  };
}

function disposeMeasureMatSet(set: MeasureMatSet) {
  set.dot.dispose();
  set.dotDim.dispose();
  set.line.dispose();
  set.dash.dispose();
  set.overlay.dispose();
  set.overlayDim.dispose();
}

function getMeasureMats(span: number): Record<MeasureColorKey, MeasureMatSet> {
  if (measureMats) return measureMats;
  measureMats = {
    direct: makeMeasureMatSet(modelPalette.value.measurement.direct, span),
    horizontal: makeMeasureMatSet(modelPalette.value.measurement.horizontal, span),
    vertical: makeMeasureMatSet(modelPalette.value.measurement.vertical, span),
  };
  return measureMats;
}

const raycaster = new THREE.Raycaster();
const ndcPoint = new THREE.Vector2();

// mesh 拓扑缓存:STL 是三角形 soup(顶点重复),先按位置合并顶点再建边表,
// 悬停时才能把"命中三角形的一条边"还原成整条几何边
// 特征库(世界坐标):mesh 首次进入测量时一次性构建
interface MeasureTopology {
  verts: THREE.Vector3[];        // 合并后顶点
  triVert: Uint32Array;          // 每角对应的合并顶点索引
  clusterOf: Int32Array;         // 每三角形的簇号
  clusters: {
    tris: number[];              // 簇内三角形序号
    normal: THREE.Vector3;
    area: number;
    feature: MeasureFeature;     // 簇对应的"平面"特征
  }[];
  edgeFeatures: MeasureFeature[];   // 全部"边"特征(共线合并后)
  circleFeatures: MeasureFeature[]; // 全部"圆"特征(孔缘)
  clusterAt: MeasureFeature[];      // 簇号 → 平面特征(快速查表)
}
let topoMesh: THREE.Mesh | null = null;
let topo: MeasureTopology | null = null;

function resetTopology() {
  topoMesh = null;
  topo = null;
  invalidateScreenCache(); // 特征库已换,旧屏幕坐标不可复用
}

// 构建:顶点合并 → 共面簇 BFS(法向分量差<0.001,同 PrusaSlicer) →
// 簇边界提取 → 闭环拟合圆(孔缘) → 其余边界共线合并成边
function ensureTopology(mesh: THREE.Mesh) {
  if (topoMesh === mesh && topo) return;
  mesh.updateMatrixWorld();
  const attr = mesh.geometry.getAttribute("position");
  const count = attr.count;
  const triCount = count / 3;

  // 1) 合并重复顶点(世界坐标)
  const mergeMap = new Map<string, number>();
  const verts: THREE.Vector3[] = [];
  const triVert = new Uint32Array(count);
  {
    const v = new THREE.Vector3();
    const w = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(attr as THREE.BufferAttribute, i);
      w.copy(v).applyMatrix4(mesh.matrixWorld);
      // 1μm 精度合并:CAD 导出的 STL 同一顶点浮点完全一致,3 位小数足够
      const key = `${Math.round(w.x * 1000)},${Math.round(w.y * 1000)},${Math.round(w.z * 1000)}`;
      let idx = mergeMap.get(key);
      if (idx === undefined) {
        idx = verts.length;
        verts.push(w.clone());
        mergeMap.set(key, idx);
      }
      triVert[i] = idx;
    }
  }

  // 2) 邻接:边 key → 两侧三角形(带方向)
  const edgeTris = new Map<number, number[]>();
  const edgeKey = (p: number, q: number) => (p < q ? p * count + q : q * count + p);
  for (let f = 0; f < count; f += 3) {
    const ia = triVert[f], ib = triVert[f + 1], ic = triVert[f + 2];
    const t = f / 3;
    for (const [p, q] of [[ia, ib], [ib, ic], [ic, ia]] as const) {
      const k = edgeKey(p, q);
      const arr = edgeTris.get(k);
      if (arr) arr.push(t);
      else edgeTris.set(k, [t]);
    }
  }

  // 3) 三角形法向
  const normals: THREE.Vector3[] = [];
  {
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (let f = 0; f < count; f += 3) {
      a.copy(verts[triVert[f]]);
      b.copy(verts[triVert[f + 1]]);
      c.copy(verts[triVert[f + 2]]);
      normals.push(
        new THREE.Vector3().subVectors(c, b).cross(new THREE.Vector3().subVectors(a, b)).normalize(),
      );
    }
  }

  // 4) 共面簇 BFS:与种子法向逐分量差 < 0.001 的邻接三角形并入
  const clusterOf = new Int32Array(triCount).fill(-1);
  const clusters: MeasureTopology["clusters"] = [];
  for (let seed = 0; seed < triCount; seed++) {
    if (clusterOf[seed] >= 0) continue;
    const ci = clusters.length;
    const n = normals[seed];
    const queue = [seed];
    clusterOf[seed] = ci;
    const tris: number[] = [];
    while (queue.length) {
      const t = queue.pop()!;
      tris.push(t);
      const f = t * 3;
      for (let e = 0; e < 3; e++) {
        const p = triVert[f + e], q = triVert[f + (e + 1) % 3];
        const neighbors = edgeTris.get(edgeKey(p, q));
        if (!neighbors) continue;
        for (const nt of neighbors) {
          if (clusterOf[nt] >= 0) continue;
          const nn = normals[nt];
          if (
            Math.abs(nn.x - n.x) < 0.001 &&
            Math.abs(nn.y - n.y) < 0.001 &&
            Math.abs(nn.z - n.z) < 0.001
          ) {
            clusterOf[nt] = ci;
            queue.push(nt);
          }
        }
      }
    }
    // 面积(簇内三角形面积和)
    let area = 0;
    for (const t of tris) {
      const f = t * 3;
      const a = verts[triVert[f]], b = verts[triVert[f + 1]], c = verts[triVert[f + 2]];
      area += new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).length() / 2;
    }
    clusters.push({ tris, normal: n.clone(), area, feature: null as never });
  }

  // 5) 簇边界段:边两侧三角形异簇(或开边界)。归每个相邻簇所有。
  //    borderSegs[ci] = Set<edgeKey>
  const borderSegsByCluster: Array<Set<number>> = clusters.map(() => new Set<number>());
  for (const [k, tris] of edgeTris) {
    if (tris.length === 2 && clusterOf[tris[0]] === clusterOf[tris[1]]) continue;
    for (const t of tris) borderSegsByCluster[clusterOf[t]].add(k);
  }

  // 6) 每簇:边界环拟合圆(≥6 点,圆度偏差 < max(0.05mm, r*2%)) → 圆特征;
  //    其余边界段做共线合并(转角 < 1.5°) → 边特征
  const edgeFeatures: MeasureFeature[] = [];
  const circleFeatures: MeasureFeature[] = [];
  clusters.forEach((_cl, ci) => {
    const segs = borderSegsByCluster[ci];
    if (!segs.size) return;

    // 顶点 → 邻接段(本簇边界内)
    const adj = new Map<number, number[]>();
    for (const k of segs) {
      const p = Math.floor(k / count), q = k % count;
      (adj.get(p) ?? adj.set(p, []).get(p)!).push(k);
      (adj.get(q) ?? adj.set(q, []).get(q)!).push(k);
    }

    // 段消耗标记;环:从任意未访问段沿邻接走,回到起点即闭环
    const consumed = new Set<number>();
    const loopOf = (startKey: number): number[] | null => {
      const startP = Math.floor(startKey / count);
      const path: number[] = [startKey];
      consumed.add(startKey);
      let cur = startKey % count;
      let guard = 0;
      while (cur !== startP) {
        const nexts = (adj.get(cur) ?? []).filter((k) => !consumed.has(k));
        if (nexts.length !== 1) {
          // 分叉/断头:释放本路径的消耗标记,回退给共线合并
          for (const k of path) consumed.delete(k);
          return null;
        }
        const nk = nexts[0];
        consumed.add(nk);
        path.push(nk);
        const p = Math.floor(nk / count);
        cur = cur === p ? nk % count : p; // 走向另一端
        if (++guard > 100000) {
          for (const k of path) consumed.delete(k);
          return null;
        }
      }
      return path;
    };

    // 圆检测(整环):环上所有顶点到质心距离一致
    const tryCircle = (keys: number[]): boolean => {
      const pts: THREE.Vector3[] = [];
      const seenV = new Set<number>();
      for (const k of keys) {
        for (const vi of [Math.floor(k / count), k % count]) {
          if (!seenV.has(vi)) {
            seenV.add(vi);
            pts.push(verts[vi]);
          }
        }
      }
      if (pts.length < 6) return false;
      const center = new THREE.Vector3();
      for (const p of pts) center.add(p);
      center.divideScalar(pts.length);
      let rSum = 0;
      for (const p of pts) rSum += p.distanceTo(center);
      const r = rSum / pts.length;
      if (r < 0.2) return false;
      let maxDev = 0;
      for (const p of pts) maxDev = Math.max(maxDev, Math.abs(p.distanceTo(center) - r));
      if (maxDev > Math.max(0.05, r * 0.02)) return false;
      circleFeatures.push({
        kind: "circle",
        id: `c${ci}_${circleFeatures.length}`,
        center,
        radius: r,
        circlePts: pts,
      });
      return true;
    };

    // 先找闭环 → 试圆;成圆则整环消耗,不成圆释放段做共线合并
    const loops: number[][] = [];
    for (const k of segs) {
      if (consumed.has(k)) continue;
      const loop = loopOf(k);
      if (loop) loops.push(loop);
    }
    for (const loop of loops) {
      if (!tryCircle(loop)) {
        for (const k of loop) consumed.delete(k);
      }
    }

    // 剩余未消耗段:共线合并成折线(同簇边界,转角 < 1.5° 视为共线)
    const remainingSet = new Set([...segs].filter((k) => !consumed.has(k)));
    const used = new Set<number>();
    const dirOf = (k: number) => {
      const p = verts[Math.floor(k / count)], q = verts[k % count];
      return new THREE.Vector3().subVectors(q, p);
    };
    const walkPolyline = (startKey: number, startVert: number): THREE.Vector3[] => {
      const pts = [verts[startVert]];
      let curKey = startKey;
      let curVert = startVert;
      used.add(curKey);
      let guard = 0;
      for (;;) {
        const p = Math.floor(curKey / count), q = curKey % count;
        const nextVert = curVert === p ? q : p;
        pts.push(verts[nextVert]);
        const nexts = (adj.get(nextVert) ?? []).filter(
          (k) => !used.has(k) && remainingSet.has(k),
        );
        if (nexts.length !== 1) break;
        const nk = nexts[0];
        const d1 = dirOf(curKey).normalize();
        const d2 = dirOf(nk);
        const d2n = d2.clone().normalize();
        // 共线:夹角 ≈ 0 或 180°(叉积模长小于 sin(1.5°))
        if (d1.clone().cross(d2n).length() > 0.0262) break;
        // 且不能走回头路(方向点积必须同号或反向连续,由端点推进保证)
        used.add(nk);
        curKey = nk;
        curVert = nextVert;
        if (++guard > 100000) break;
      }
      return pts;
    };
    for (const k of remainingSet) {
      if (used.has(k)) continue;
      const p = Math.floor(k / count);
      const pts = walkPolyline(k, p);
      if (pts.length >= 2 && pts[0].distanceTo(pts[pts.length - 1]) > 0.05) {
        edgeFeatures.push({
          kind: "edge",
          id: `e${ci}_${edgeFeatures.length}`,
          edgePts: pts,
        });
      }
    }
  });

  // 7) 平面特征(含高亮叠层几何与轮廓)
  const clusterAt: MeasureFeature[] = [];
  clusters.forEach((cl, ci) => {
    const trisFlat = new Float32Array(cl.tris.length * 9);
    let o = 0;
    for (const t of cl.tris) {
      for (let e = 0; e < 3; e++) {
        const v = verts[triVert[t * 3 + e]];
        trisFlat[o++] = v.x;
        trisFlat[o++] = v.y;
        trisFlat[o++] = v.z;
      }
    }
    const outline: THREE.Vector3[] = [];
    for (const k of borderSegsByCluster[ci]) {
      const p = verts[Math.floor(k / count)], q = verts[k % count];
      outline.push(p, q);
    }
    const feature: MeasureFeature = {
      kind: "plane",
      id: `p${ci}`,
      planeTris: trisFlat,
      planeOutline: outline,
      planeNormal: cl.normal,
      planeArea: cl.area,
    };
    cl.feature = feature;
    clusterAt.push(feature);
  });

  topoMesh = mesh;
  topo = { verts, triVert, clusterOf, clusters, edgeFeatures, circleFeatures, clusterAt };
}

function fmtMm(v: number): string {
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function disposeMeasureGroup() {
  if (measureGroup.value) {
    scene.value?.remove(measureGroup.value);
    // 共享几何(dotGeo)会被多个 mesh 引用,去重后只 dispose 一次
    const disposed = new Set<THREE.BufferGeometry>();
    measureGroup.value.traverse((o) => {
      const g = (o as THREE.Mesh).geometry;
      if (g && !disposed.has(g)) {
        disposed.add(g);
        g.dispose();
      }
    });
    measureGroup.value = null;
  }
}

function disposeMeasureMats() {
  if (!measureMats) return;
  for (const set of Object.values(measureMats)) disposeMeasureMatSet(set);
  measureMats = null;
  disposeSelMats();
}

function clearMeasure() {
  cancelHoverFrame();
  pointerDownAt = null;
  disposeMeasureGroup();
  disposeMeasureMats();
  selA.value = null;
  selB.value = null;
  hoverFeature = null;
  measureRows.value = [];
  measureTags.value = [];
  invalidate();
}

function setMeasureMode(on: boolean) {
  clearMeasure();
  measureMode.value = on;
}

// 面板 ✕:删除第 1/第 2 个选中对象(删第 1 个时把第 2 个提升上来)
function removeSelection(which: 1 | 2) {
  if (which === 1) {
    selA.value = selB.value;
    selB.value = null;
  } else {
    selB.value = null;
  }
  rebuildMeasureVisuals();
}

// 点击选择状态机(同 Bambu Studio):
// 未选 → 选 A;只选 A:同一特征=取消 A,否则选 B;
// 两个都选:点 A=B 提升为 A;点 B=取消 B;点新特征=B 替换
function applyFeatureClick(f: MeasureFeature) {
  if (!selA.value) {
    selA.value = f;
  } else if (!selB.value) {
    if (selA.value.id === f.id) selA.value = null;
    else selB.value = f;
  } else {
    if (selA.value.id === f.id) {
      selA.value = selB.value;
      selB.value = null;
    } else if (selB.value.id === f.id) {
      selB.value = null;
    } else {
      selB.value = f;
    }
  }
  rebuildMeasureVisuals();
}

// 依据 selA/selB/hover 重建全部测量可视化(特征高亮 + 测量线)与标签/面板行
// Both selection slots retain their identity across the scene and the panel.
// 每个"选中槽位"的成套材质,懒创建,clearMeasure 统一释放
const selMats: Record<"a" | "b", MeasureMatSet | null> = { a: null, b: null };
function getSelMats(slot: "a" | "b", span: number): MeasureMatSet {
  if (!selMats[slot]) {
    selMats[slot] = makeMeasureMatSet(modelPalette.value.selection[slot], span);
  }
  return selMats[slot]!;
}
function disposeSelMats() {
  for (const k of ["a", "b"] as const) {
    if (selMats[k]) {
      disposeMeasureMatSet(selMats[k]!);
      selMats[k] = null;
    }
  }
}

function rebuildMeasureVisuals() {
  const s = scene.value;
  if (!s) return;
  disposeMeasureGroup();

  const mesh = currentMesh.value;
  const span = mesh
    ? Math.max(new THREE.Box3().setFromObject(mesh).getSize(new THREE.Vector3()).length(), 1)
    : 100;
  const dotR = Math.max(span * 0.004, 0.4);
  const mats = getMeasureMats(span);
  const set = mats.direct;

  const g = new THREE.Group();
  const labels: MeasureLabel[] = [];
  // 悬停切换会高频重建本 Group:所有标记球共享一个 SphereGeometry,
  // 避免每次悬停都 new N 个几何(释放见 disposeMeasureGroup 的去重 Set)
  const dotGeo = new THREE.SphereGeometry(dotR, 14, 10);
  const addDot = (p: THREE.Vector3, mat: THREE.MeshBasicMaterial) => {
    const dot = new THREE.Mesh(dotGeo, mat);
    dot.position.copy(p);
    g.add(dot);
  };
  const addLine = (a: THREE.Vector3, b: THREE.Vector3, mat: THREE.LineBasicMaterial) => {
    const geo = new THREE.BufferGeometry().setFromPoints([a, b]);
    g.add(new THREE.Line(geo, mat));
  };
  const addPolyline = (pts: THREE.Vector3[], mat: THREE.LineBasicMaterial) => {
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    g.add(new THREE.Line(geo, mat));
  };

  // 单个特征的高亮绘制:mats 指定配色(悬停=淡绿,A=橙,B=蓝)
  const drawFeature = (f: MeasureFeature, fSet: MeasureMatSet, dim: boolean) => {
    const overlayMat = dim ? fSet.overlayDim : fSet.overlay;
    const lineMat = fSet.line;
    const dotMat = dim ? fSet.dotDim : fSet.dot;
    switch (f.kind) {
      case "point":
        addDot(f.pos!, dotMat);
        break;
      case "edge": {
        const pts = f.edgePts!;
        if (pts.length === 2) addLine(pts[0], pts[1], lineMat);
        else addPolyline(pts, lineMat);
        addDot(pts[0], dotMat);
        addDot(pts[pts.length - 1], dotMat);
        break;
      }
      case "circle": {
        // 环:用闭环点 + 闭合回起点
        const pts = [...f.circlePts!, f.circlePts![0]];
        addPolyline(pts, lineMat);
        break;
      }
      case "plane": {
        // 平面:三角形叠层高亮 + 边界轮廓
        if (f.planeTris) {
          const geo = new THREE.BufferGeometry();
          geo.setAttribute("position", new THREE.BufferAttribute(f.planeTris, 3));
          g.add(new THREE.Mesh(geo, overlayMat));
        }
        if (f.planeOutline && f.planeOutline.length >= 2) {
          const geo = new THREE.BufferGeometry().setFromPoints(f.planeOutline);
          g.add(new THREE.LineSegments(geo, lineMat));
        }
        break;
      }
    }
  };

  if (hoverFeature) drawFeature(hoverFeature, set, true);
  if (selA.value) drawFeature(selA.value, getSelMats("a", span), false);
  if (selB.value) drawFeature(selB.value, getSelMats("b", span), false);

  // 成对测量:返回 3D 线段(画出来 + 挂标签)与面板行
  const pair = computePair(selA.value, selB.value);
  for (const line of pair.lines) {
    addLine(line.a, line.b, mats[line.kind].line);
    addDot(line.a, mats[line.kind].dot);
    addDot(line.b, mats[line.kind].dot);
    labels.push({
      id: line.id,
      text: `${line.label} ${fmtMm(line.a.distanceTo(line.b))} mm`,
      kind: line.kind,
      anchorWorld: line.a.clone().add(line.b).multiplyScalar(0.5),
      x: 0, y: 0,
    });
  }
  measureRows.value = pair.rows;
  measureTags.value = labels;

  if (hoverFeature || selA.value || selB.value || pair.lines.length) {
    s.add(g);
    measureGroup.value = g;
  }
  updateMeasureTags();
  invalidate();
}

// 标签位置刷新:锚定标签做 3D 投影(每帧渲染时调用)
function updateMeasureTags() {
  const cam = camera.value;
  const el = containerEl.value;
  if (!cam || !el) return;
  for (const tag of measureTags.value) {
    const v = tag.anchorWorld.clone().project(cam);
    tag.x = (v.x * 0.5 + 0.5) * el.clientWidth;
    tag.y = (-v.y * 0.5 + 0.5) * el.clientHeight;
  }
}

// ---------------------------------------------------------------------------
// 成对测量:两个特征间的 3D 测量线(带标签)与面板结果行
// 圆在测量中按"圆心点"参与;平面按"点在面上投影/法向夹角"参与
// ---------------------------------------------------------------------------
interface PairLine {
  id: string;
  label: string;
  kind: MeasureColorKey;
  a: THREE.Vector3;
  b: THREE.Vector3;
}

// 点到线段的最近点(含参数)
function closestOnSegment(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): { point: THREE.Vector3; t: number } {
  const ab = new THREE.Vector3().subVectors(b, a);
  const len2 = ab.lengthSq();
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, new THREE.Vector3().subVectors(p, a).dot(ab) / len2));
  return { point: a.clone().lerp(b, t), t };
}

// 线段-线段最近点对(标准算法)
function closestSegSeg(p1: THREE.Vector3, q1: THREE.Vector3, p2: THREE.Vector3, q2: THREE.Vector3): [THREE.Vector3, THREE.Vector3] {
  const d1 = new THREE.Vector3().subVectors(q1, p1);
  const d2 = new THREE.Vector3().subVectors(q2, p2);
  const r = new THREE.Vector3().subVectors(p1, p2);
  const a = d1.lengthSq(), e = d2.lengthSq(), f = d2.dot(r);
  let s = 0, t = 0;
  if (a <= 1e-12 && e <= 1e-12) return [p1.clone(), p2.clone()];
  if (a <= 1e-12) t = Math.max(0, Math.min(1, f / e));
  else {
    const c = d1.dot(r);
    if (e <= 1e-12) s = Math.max(0, Math.min(1, -c / a));
    else {
      const b = d1.dot(d2);
      const denom = a * e - b * b;
      s = denom !== 0 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.max(0, Math.min(1, -c / a)); }
      else if (t > 1) { t = 1; s = Math.max(0, Math.min(1, (b - c) / a)); }
    }
  }
  return [p1.clone().add(d1.multiplyScalar(s)), p2.clone().add(d2.clone().multiplyScalar(t))];
}

// 特征的"锚点":点→自身;圆→圆心;边→屏幕最近点(无法确定时取中点);平面→面上最近点
function featureAnchor(f: MeasureFeature, hint?: THREE.Vector3): THREE.Vector3 {
  switch (f.kind) {
    case "point": return f.pos!;
    case "circle": return f.center!;
    case "edge": {
      const pts = f.edgePts!;
      const a = pts[0], b = pts[pts.length - 1];
      if (hint) return closestOnSegment(hint, a, b).point;
      return a.clone().add(b).multiplyScalar(0.5);
    }
    default: return hint ? hint.clone() : new THREE.Vector3();
  }
}

function computePair(a: MeasureFeature | null, b: MeasureFeature | null): { lines: PairLine[]; rows: MeasureRow[] } {
  const lines: PairLine[] = [];
  const rows: MeasureRow[] = [];
  if (!a || !b) return { lines, rows };

  // 点-点(圆按圆心):三色直角三角形 + Δ 行
  if ((a.kind === "point" || a.kind === "circle") && (b.kind === "point" || b.kind === "circle")) {
    const pa = featureAnchor(a), pb = featureAnchor(b);
    const d = new THREE.Vector3().subVectors(pb, pa);
    lines.push({ id: "direct", label: t("preview.measureDirect"), kind: "direct", a: pa, b: pb });
    const horizontal = Math.hypot(d.x, d.z);
    const vertical = Math.abs(d.y);
    if (horizontal > 0.05 && vertical > 0.05) {
      const corner = new THREE.Vector3(pb.x, pa.y, pb.z);
      lines.push({ id: "horizontal", label: t("preview.measureHorizontal"), kind: "horizontal", a: pa, b: corner });
      lines.push({ id: "vertical", label: t("preview.measureVertical"), kind: "vertical", a: corner, b: pb });
    }
    rows.push({ label: t("preview.measureDirect"), value: `${fmtMm(d.length())} mm` });
    if (horizontal > 0.05) rows.push({ label: t("preview.measureHorizontal"), value: `${fmtMm(horizontal)} mm` });
    if (vertical > 0.05) rows.push({ label: t("preview.measureVertical"), value: `${fmtMm(vertical)} mm` });
    rows.push({ label: "ΔX", value: `${fmtMm(Math.abs(d.x))} mm` });
    rows.push({ label: "ΔY", value: `${fmtMm(Math.abs(d.y))} mm` });
    rows.push({ label: "ΔZ", value: `${fmtMm(Math.abs(d.z))} mm` });
    return { lines, rows };
  }

  // 点-边(或 圆心-边):垂线段 + 距离
  const pointish = (f: MeasureFeature) => f.kind === "point" || f.kind === "circle";
  if (pointish(a) && b.kind === "edge") {
    const p = featureAnchor(a);
    const foot = closestOnSegment(p, b.edgePts![0], b.edgePts![b.edgePts!.length - 1]);
    lines.push({ id: "dist", label: t("preview.measureDistance"), kind: "direct", a: p, b: foot.point });
    rows.push({ label: t("preview.measureDistance"), value: `${fmtMm(p.distanceTo(foot.point))} mm` });
    return { lines, rows };
  }
  if (a.kind === "edge" && pointish(b)) {
    return computePair(b, a);
  }

  // 点-面(或 圆心-面):点到面的垂线段 + 距离
  if (pointish(a) && b.kind === "plane") {
    const p = featureAnchor(a);
    const n = b.planeNormal!;
    // 平面上任一点:轮廓第一点
    const p0 = b.planeOutline![0];
    const dist = new THREE.Vector3().subVectors(p, p0).dot(n);
    const foot = p.clone().sub(n.clone().multiplyScalar(dist));
    lines.push({ id: "dist", label: t("preview.measureDistance"), kind: "direct", a: p, b: foot });
    rows.push({ label: t("preview.measureDistance"), value: `${fmtMm(Math.abs(dist))} mm` });
    return { lines, rows };
  }
  if (a.kind === "plane" && pointish(b)) {
    return computePair(b, a);
  }

  // 边-边:公垂线段 + 距离;不平行再给夹角
  if (a.kind === "edge" && b.kind === "edge") {
    const [pa, pb] = closestSegSeg(
      a.edgePts![0], a.edgePts![a.edgePts!.length - 1],
      b.edgePts![0], b.edgePts![b.edgePts!.length - 1],
    );
    lines.push({ id: "dist", label: t("preview.measureDistance"), kind: "direct", a: pa, b: pb });
    rows.push({ label: t("preview.measureDistance"), value: `${fmtMm(pa.distanceTo(pb))} mm` });
    const d1 = new THREE.Vector3().subVectors(a.edgePts![a.edgePts!.length - 1], a.edgePts![0]).normalize();
    const d2 = new THREE.Vector3().subVectors(b.edgePts![b.edgePts!.length - 1], b.edgePts![0]).normalize();
    const angleDeg = (Math.acos(Math.min(1, Math.abs(d1.dot(d2)))) * 180) / Math.PI;
    rows.push({ label: t("preview.measureAngle"), value: `${fmtMm(angleDeg)}°` });
    return { lines, rows };
  }

  // 边-面:边与面的夹角(边方向与面法向夹角的余角);平行时给距离
  if (a.kind === "edge" && b.kind === "plane") {
    const d = new THREE.Vector3().subVectors(a.edgePts![a.edgePts!.length - 1], a.edgePts![0]).normalize();
    const n = b.planeNormal!;
    const sinA = Math.abs(d.dot(n));
    const angleDeg = (Math.asin(Math.min(1, sinA)) * 180) / Math.PI;
    rows.push({ label: t("preview.measureAngle"), value: `${fmtMm(angleDeg)}°` });
    if (sinA < 0.017) {
      // 平行:给边到面的距离
      const p0 = b.planeOutline![0];
      const dist = Math.abs(new THREE.Vector3().subVectors(a.edgePts![0], p0).dot(n));
      rows.push({ label: t("preview.measureDistance"), value: `${fmtMm(dist)} mm` });
    }
    return { lines, rows };
  }
  if (a.kind === "plane" && b.kind === "edge") {
    return computePair(b, a);
  }

  // 面-面:法向夹角;平行时给间距
  if (a.kind === "plane" && b.kind === "plane") {
    const n1 = a.planeNormal!, n2 = b.planeNormal!;
    const cosA = Math.min(1, Math.abs(n1.dot(n2)));
    const angleDeg = (Math.acos(cosA) * 180) / Math.PI;
    if (angleDeg < 1) {
      const p1 = a.planeOutline![0], p2 = b.planeOutline![0];
      const dist = Math.abs(new THREE.Vector3().subVectors(p2, p1).dot(n1));
      rows.push({ label: t("preview.measureDistance"), value: `${fmtMm(dist)} mm` });
    } else {
      rows.push({ label: t("preview.measureAngle"), value: `${fmtMm(angleDeg)}°` });
    }
    return { lines, rows };
  }

  // 圆-圆 / 圆-边 / 圆-面:圆心按点处理(上面分支已覆盖 point/circle 混合,
  // 仅剩 circle-circle 走点-点,circle-edge 走点-边,circle-plane 走点-面,均已包含)
  return { lines, rows };
}

// 屏幕空间点到线段的最近距离与参数 t
function screenSegClosest(ax: number, ay: number, bx: number, by: number, px: number, py: number) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const tt = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return { dist: Math.hypot(px - (ax + tt * dx), py - (ay + tt * dy)), t: tt };
}

// 特征拾取(同 PrusaSlicer 优先级):顶点(12px) > 圆环(10px) > 边(10px) > 平面
function pickFeature(ev: PointerEvent): MeasureFeature | null {
  const mesh = currentMesh.value;
  const cam = camera.value;
  const canvas = canvasEl.value;
  if (!mesh || !cam || !canvas) return null;

  const rect = canvas.getBoundingClientRect();
  const localX = ev.clientX - rect.left;
  const localY = ev.clientY - rect.top;
  ndcPoint.set((localX / rect.width) * 2 - 1, -(localY / rect.height) * 2 + 1);
  raycaster.setFromCamera(ndcPoint, cam);
  const hits = raycaster.intersectObject(mesh, false);
  if (hits.length === 0) return null;

  ensureTopology(mesh);
  const T = topo!;
  const hit = hits[0];
  const face = hit.face;
  if (!face) return null;
  const screens = getFeatureScreens(T, cam, rect.width, rect.height);

  const toScreen = (v: THREE.Vector3) => {
    const p = v.clone().project(cam);
    return { x: (p.x * 0.5 + 0.5) * rect.width, y: (-p.y * 0.5 + 0.5) * rect.height };
  };

  // 1) 顶点:命中三角形的 3 个顶点(合并索引)
  const triIdx = [face.a, face.b, face.c].map((i) => T.triVert[i]);
  const vertices: Array<{ vi: number; d: number }> = [];
  for (const vi of triIdx) {
    const sp = toScreen(T.verts[vi]);
    const d = Math.hypot(sp.x - localX, sp.y - localY);
    if (d <= 12) vertices.push({ vi, d });
  }
  for (const vertex of vertices.sort((a, b) => a.d - b.d)) {
    if (isMeasurePointVisible(T.verts[vertex.vi], mesh, cam, screens.visibility)) {
      return { kind: "point", id: `v${vertex.vi}`, pos: T.verts[vertex.vi].clone() };
    }
  }

  // 2) 边与圆:遍历特征库,屏幕空间最近者胜。
  //    投影结果按"相机+视口签名"缓存:鼠标扫过而相机静止时(最常见的悬停场景)
  //    跳过全部特征点的重复 project() 调用,只做距离比较
  const candidates = new Map<string, { f: MeasureFeature; d: number; point: THREE.Vector3 }>();
  const consider = (f: MeasureFeature, dist: number, point: () => THREE.Vector3) => {
    if (dist > 10) return;
    const previous = candidates.get(f.id);
    if (!previous || dist < previous.d) candidates.set(f.id, { f, d: dist, point: point() });
  };
  T.circleFeatures.forEach((f, fi) => {
    screens.circles[fi].forEach((sp, i) => {
      consider(f, Math.hypot(sp.x - localX, sp.y - localY), () => f.circlePts![i]);
    });
  });
  T.edgeFeatures.forEach((f, fi) => {
    const pts = f.edgePts!;
    const sps = screens.edges[fi];
    for (let i = 0; i + 1 < pts.length; i++) {
      const closest = screenSegClosest(sps[i].x, sps[i].y, sps[i + 1].x, sps[i + 1].y, localX, localY);
      consider(f, closest.dist, () => {
        // A screen-space fraction is not a world-space fraction in perspective.
        const a = sps[i].depth, b = sps[i + 1].depth;
        const denominator = (1 - closest.t) * b + closest.t * a;
        const fraction = denominator > 0 ? closest.t * a / denominator : closest.t;
        return pts[i].clone().lerp(pts[i + 1], fraction);
      });
    }
  });
  // Back-side pockets can project closer than the visible face's edges. Check
  // only nearby candidates, and continue when an earlier candidate is hidden.
  for (const candidate of [...candidates.values()].sort((a, b) => a.d - b.d)) {
    if (isMeasurePointVisible(candidate.point, mesh, cam, screens.visibility)) return candidate.f;
  }

  // 3) 平面:命中三角形所在的共面簇
  const tri = Math.floor(face.a / 3);
  return T.clusterAt[T.clusterOf[tri]];
}

// 特征点屏幕坐标缓存:相机/视口不变时复用(鼠标悬停高频调用,
// 相机每帧变化时退化为逐次重算,与无缓存等价)
interface FeatureScreens {
  edges: Array<Array<{ x: number; y: number; depth: number }>>;
  circles: Array<Array<{ x: number; y: number; depth: number }>>;
  visibility: Map<string, boolean>;
}
let screenCache: { sig: string; data: FeatureScreens } | null = null;

function invalidateScreenCache() {
  screenCache = null;
}

function getFeatureScreens(
  T: MeasureTopology,
  cam: THREE.PerspectiveCamera,
  w: number,
  h: number,
): FeatureScreens {
  const sig = `${cam.position.x},${cam.position.y},${cam.position.z}|${cam.quaternion.x},${cam.quaternion.y},${cam.quaternion.z},${cam.quaternion.w}|${cam.projectionMatrix.elements.join(',')}|${w}x${h}`;
  if (screenCache && screenCache.sig === sig) return screenCache.data;
  const project = (v: THREE.Vector3) => {
    const p = v.clone().project(cam);
    const depth = -v.clone().applyMatrix4(cam.matrixWorldInverse).z;
    return { x: (p.x * 0.5 + 0.5) * w, y: (-p.y * 0.5 + 0.5) * h, depth };
  };
  const data: FeatureScreens = {
    edges: T.edgeFeatures.map((f) => f.edgePts!.map(project)),
    circles: T.circleFeatures.map((f) => f.circlePts!.map(project)),
    visibility: new Map(),
  };
  screenCache = { sig, data };
  return data;
}

function isMeasurePointVisible(
  point: THREE.Vector3,
  mesh: THREE.Mesh,
  cam: THREE.PerspectiveCamera,
  cache: Map<string, boolean>,
): boolean {
  // Topology already merges vertices at 1 micrometre; the finer key also lets
  // shared edges reuse the check without growing the cache during long drags.
  const key = `${Math.round(point.x * 1e6)},${Math.round(point.y * 1e6)},${Math.round(point.z * 1e6)}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const projected = point.clone().project(cam);
  let visible = projected.z >= -1 && projected.z <= 1;
  if (visible) {
    ndcPoint.set(projected.x, projected.y);
    raycaster.setFromCamera(ndcPoint, cam);
    const distance = raycaster.ray.origin.distanceTo(point);
    const depth = -point.clone().applyMatrix4(cam.matrixWorldInverse).z;
    const cosine = depth / distance;
    const near = raycaster.near, far = raycaster.far;
    try {
      // Raycaster distances are radial; camera clipping planes use view depth.
      // Ignore clipped surfaces and stop before the feature's own boundary.
      raycaster.near = cam.near / cosine;
      raycaster.far = Math.min(cam.far / cosine, distance - 0.002);
      visible = raycaster.far < raycaster.near || raycaster.intersectObject(mesh, false).length === 0;
    } finally {
      raycaster.near = near;
      raycaster.far = far;
    }
  }
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  cache.set(key, visible);
  return visible;
}

// hover 状态
function updateHover(ev: PointerEvent) {
  const next = pickFeature(ev);
  // 同一特征不重建(避免每帧重建 Group)
  if (next?.id === hoverFeature?.id) return;
  hoverFeature = next;
  rebuildMeasureVisuals();
}

// mousemove 用 rAF 合并:每帧最多一次特征拾取
let hoverPending: PointerEvent | null = null;
let hoverRafId: number | null = null;

function cancelHoverFrame() {
  if (hoverRafId !== null) cancelAnimationFrame(hoverRafId);
  hoverRafId = null;
  hoverPending = null;
}

function clearMeasureHover() {
  cancelHoverFrame();
  if (!hoverFeature) return;
  hoverFeature = null;
  rebuildMeasureVisuals();
}

function onCanvasPointerMove(e: PointerEvent) {
  if (!measureMode.value || disposed || inspectionOpen.value) return;
  // Returning an orbit drag to its starting pixel must not turn it back into a click.
  if (pointerDownAt && (pointerDownAt.id !== e.pointerId || e.buttons !== 1 ||
    Math.hypot(e.clientX - pointerDownAt.x, e.clientY - pointerDownAt.y) > 5)) pointerDownAt = null;
  // Pressed pointers belong to orbit/pan, never to deferred hover picking.
  if (e.buttons !== 0 || pointerDownAt) {
    clearMeasureHover();
    return;
  }
  hoverPending = e;
  if (hoverRafId === null) {
    hoverRafId = requestAnimationFrame(() => {
      hoverRafId = null;
      const ev = hoverPending;
      hoverPending = null;
      if (ev && measureMode.value && !disposed && !inspectionOpen.value && !pointerDownAt) updateHover(ev);
    });
  }
}

// 区分「点击取点」与「拖拽旋转」:位移超过 5px 视为旋转
let pointerDownAt: { x: number; y: number; id: number } | null = null;

function onCanvasPointerDown(e: PointerEvent) {
  clearMeasureHover();
  pointerDownAt = measureMode.value && !inspectionOpen.value && e.isPrimary && e.button === 0 && e.buttons === 1
    ? { x: e.clientX, y: e.clientY, id: e.pointerId } : null;
}

function onCanvasPointerLeave() {
  pointerDownAt = null;
  clearMeasureHover();
}

function onCanvasPointerUp(e: PointerEvent) {
  const start = pointerDownAt;
  pointerDownAt = null;
  if (!measureMode.value || !start || start.id !== e.pointerId) return;
  // 仅左键取点:右键(平移)/中键(缩放)的点击不算测量
  if (e.button !== 0 || e.buttons !== 0) return;
  if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) return;

  // 点击时重新拾取一次(比依赖 hover 更可靠,比如鼠标静止后场景变了)
  const feat = pickFeature(e);
  if (!feat) return;
  applyFeatureClick(feat);
}

function onMeasureKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented || inspectionOpen.value || !measureMode.value) return;
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('[role="dialog"], [role="alertdialog"], dialog')) return;
  if (target?.closest('.measure-panel')) measureButton.value?.focus({ preventScroll: true });
  setMeasureMode(false);
}

// 防抖渲染(参数快速调整时)
let renderTimer: number | null = null;
function scheduleRender() {
  if (renderTimer !== null) window.clearTimeout(renderTimer);
  renderTimer = null;
  if (inspectionOpen.value) return;
  renderTimer = window.setTimeout(() => {
    renderTimer = null;
    void renderCurrent(false, true);
  }, 300);
}

// 切换部件时立即渲染
watch(activePart, () => {
  cancelCameraMotion();
  finishParameterSettle();
  resetRefresh();
  setMeasureMode(false);
  renderCurrent();
});

watch(() => ui.stencilFabricationMode, () => {
  if (appMode.value === 'stencil') renderCurrent();
});

// Drafts gate both pockets even before the saved CAD parameters change.
watch(placementPending, scheduleRender);

watch(() => store.config.jigPrintSide, side => {
  const assembly = currentAssembly.value;
  if (!sharedStencil.value || placementPending.value || activePart.value !== 'assembly' || !assembly
    || JIG_PARTS.some(part => displayedPartHashes.get(part) !== partHash(part))) return;
  if (setSharedJigPrintingSide(assembly, side)) invalidate();
});

// 参数稳定 1.2s 后后台预热其它部件,之后切 tab 直接命中缓存
let preloadTimer: number | null = null;
function schedulePreload(delay = 1200) {
  if (preloadTimer !== null) window.clearTimeout(preloadTimer);
  preloadTimer = null;
  if (disposed || inspectionOpen.value) return;
  preloadTimer = window.setTimeout(() => {
    preloadTimer = null;
    if (store.pythonDetected && !loading.value) void preloadAllParts();
  }, delay);
}

watchPreviewGeometryChanges(() => store.config, () => {
  // appMode is present in the shared geometry source for other consumers, but
  // this viewport already renders the new active part in its mode watcher.
  // Ignore only that one derived notification to avoid duplicate IPC work.
  if (ignoreNextModeGeometry) { ignoreNextModeGeometry = false; return; }
  resetRefresh();
  resetExport();
  ++renderSeq; // Invalidate immediately, including during the render debounce.
  // A stale preload must not keep the Python worker busy while the user is
  // waiting for the newly selected parameters to appear in the preview.
  cancelPreviewTasks(["preload"], true);
  cancelPreviewTasks(["preview"]);
  scheduleRender();
  schedulePreload();
});

// 监听 Python 检测状态
watch(
  () => store.pythonDetected,
  (detected) => {
    resetRefresh();
    if (detected) {
      renderCurrent();
    }
  }
);

// 主题切换 → 更新网格颜色(背景走 CSS 渐变,模型不动)
watch(
  () => ui.resolvedTheme,
  (theme) => {
    // 替换旧网格(remove + dispose,避免反复切换累积显存)
    const old = scene.value?.children.find((c) => c instanceof THREE.GridHelper);
    if (old) {
      scene.value?.remove(old);
      old.geometry.dispose();
      const mat = old.material as THREE.Material | THREE.Material[];
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat.dispose();
    }
    const grid = new THREE.GridHelper(
      400, 20,
      theme === "dark" ? 0x5C5C5F : 0x737373,
      theme === "dark" ? 0x3A3A3D : 0xD4D4D4,
    );
    scene.value?.add(grid);
    invalidate();
  }
);

// A skin change is visual only: keep geometry, camera, selection, and the
// exploded positions intact, with no CAD generation or texture recreation.
watch(() => ui.skin, () => {
  finishParameterSettle();
  const palette = modelPalette.value;
  const material = currentMesh.value?.material;
  if (material instanceof THREE.MeshStandardMaterial) {
    material.color.setHex(activePart.value === 'assembly' ? palette.assembly : palette.parts[activePart.value]);
    material.metalness = palette.plastic.metalness;
    material.roughness = ui.skin === 'classic' ? 0.7 : palette.plastic.roughness;
  }
  if (currentAssembly.value) recolorJigAssembly(currentAssembly.value, palette);
  if (measureMats) {
    for (const kind of ['direct', 'horizontal', 'vertical'] as const) {
      Object.values(measureMats[kind]).forEach(mat => mat.color.setHex(palette.measurement[kind]));
    }
  }
  for (const slot of ['a', 'b'] as const) {
    if (selMats[slot]) Object.values(selMats[slot]!).forEach(mat => mat.color.setHex(palette.selection[slot]));
  }
  const axes = scene.value?.children.find((object): object is THREE.AxesHelper => object instanceof THREE.AxesHelper);
  if (axes) {
    if (ui.skin === 'sakura') axes.setColors(palette.measurement.direct, palette.measurement.horizontal, palette.measurement.vertical);
    else {
      const colors = axes.geometry.getAttribute('color');
      (colors.array as Float32Array).set(axes.userData.classicColors);
      colors.needsUpdate = true;
    }
  }
  invalidate();
});

// 预生成当前模式的所有部件(后台),填满缓存
const preloading = ref<Map<string, { hash: string; generation: number }>>(new Map());
const allParts = computed<PartName[]>(() =>
  appMode.value === "stencil"
    ? partTabs.value.map((tab) => tab.name).filter((name): name is PartName => name !== "assembly")
    : ["base", "insert", "cover"]
);

async function preloadAllParts() {
  // 未导入数据不预热；导入后的有效几何变化会自动触发。
  if (disposed || inspectionOpen.value || !store.pythonDetected || !hasData.value || placementPending.value) return;
  const hash = paramsHash();
  const generation = cacheGeneration;
  const params = buildScadParams();
  for (const part of allParts.value) {
    if (disposed || inspectionOpen.value || loading.value || generation !== cacheGeneration || paramsHash() !== hash) return;
    if (stlCache.value[part]?.paramsHash === partHash(part, params)) continue;
    const pending = preloading.value.get(part);
    if (pending?.hash === hash && pending.generation === generation) continue;

    const request = { hash, generation };
    preloading.value.set(part, request);
    try {
      await ensurePart(part, generation, params, false, true);
      if (!canCacheResult(hash, generation)) return;
    } catch (e) {
      if (canCacheResult(hash, generation) && !isGenerationCancelled(e)) console.warn(`[preload] ${part} failed:`, e);
    } finally {
      const current = preloading.value.get(part);
      if (current?.hash === hash && current.generation === generation) preloading.value.delete(part);
    }
  }
}

// 手动刷新:清缓存 + 重新生成所有 3 个部件
const refreshing = ref(false);
const refreshState = computed(() => refreshing.value ? 'busy' : refreshCompleted.value ? 'success' : 'idle');
const exportState = computed(() => exporting.value ? 'busy'
  : exportCompleted.value && !workSession.hasUnexportedChanges ? 'success' : 'idle');
async function refreshAll() {
  if (disposed || refreshing.value || inspectionOpen.value || !canUseModel.value || placementPending.value) return;
  finishParameterSettle();
  resetRefresh();
  refreshing.value = true;
  const generation = ++cacheGeneration;
  ++renderSeq;
  cancelPreviewTasks(["preview", "preload", "metrics"]);
  printMetrics.invalidate();
  if (renderTimer !== null) window.clearTimeout(renderTimer);
  if (preloadTimer !== null) window.clearTimeout(preloadTimer);
  renderTimer = preloadTimer = null;
  preloading.value.clear();
  const active = activePart.value;
  const hash = paramsHash();
  const retainedParts = active === "assembly" ? ["insert", "base", "cover"] : [active];
  const staleCache = Object.fromEntries(
    Object.entries(stlCache.value).filter(([part]) => !retainedParts.includes(part as PreviewName))
  );
  clearStlCache(staleCache, releaseGeometry);
  stlCache.value = Object.fromEntries(Object.entries(stlCache.value).filter(([part]) => retainedParts.includes(part as PreviewName)));
  try {
    const rendered = await renderCurrent(true);
    if (rendered && canCacheResult(hash, generation) && activePart.value === active
      && !inspectionOpen.value && !store.gerberImporting) completeRefresh();
    schedulePreload();
    scheduleMetrics();
  } finally {
    refreshing.value = false;
  }
}

watch(() => store.gerberImporting, importing => {
  if (importing) {
    finishParameterSettle();
    resetRefresh();
    resetExport();
  }
}, { flush: 'sync' });
watch(inspectionOpen, resetRefresh);

// —— 打印信息(体积/用料估算) ——
// 体积由 Python 端 build123d 精确计算;克重按 PLA 密度 1.24 g/cm³ 估算
const PLA_DENSITY_G_CM3 = 1.24;
const showMetrics = ref(false);
const metricsButton = ref<HTMLButtonElement | null>(null);
let lastDxfKerfWidthMm = 0;
watch(showModelTools, visible => {
  if (visible) return;
  if (measureMode.value) setMeasureMode(false);
  showMetrics.value = false;
});
const metricsPlan = computed(() => currentExportPlan('stl'));
const metricsPlacement = computed(() => separateJigs.value ? {
  top: fixturePlacementStatus(store.configForJigSide('top')),
  bottom: fixturePlacementStatus(store.configForJigSide('bottom')),
} : null);
const metricsSnapshot = computed(() => {
  if (!showMetrics.value || !store.pythonDetected || !hasData.value) return null;
  const placement = metricsPlacement.value;
  if (!placement && placementPending.value) return null;
  const plan = placement ? metricsPlan.value.filter(({ jigSide }) =>
    (jigSide === 'top' || jigSide === 'bottom') && placement[jigSide] === 'ready') : metricsPlan.value;
  if (!plan.length) return null;
  const parts = captureModelExportParts(store.config, plan);
  const entries = parts.map(part => {
    const key = `${part.rust}:${scadPartHash(part.params, part.name)}`;
    return [part.filename, { key, part: part.rust, params: part.params }] as const;
  });
  return {
    hash: JSON.stringify(entries.map(([filename, entry]) => [filename, entry.key])),
    params: Object.fromEntries(entries),
    parts: parts.map(part => part.filename),
  };
});
const printMetrics = usePartMetrics(
  () => metricsSnapshot.value,
  hash => !inspectionOpen.value && metricsSnapshot.value?.hash === hash,
  (filename, parts, signal) => {
    const { part, params } = parts[filename];
    return generationTasks.run<PartMetrics>("part_metrics", { params, part }, "metrics", signal);
  },
  (filename, parts) => parts[filename].key,
);
const { metrics, loading: metricsLoading, load: loadMetrics } = printMetrics;
let metricsTimer: number | null = null;

function scheduleMetrics() {
  if (metricsTimer !== null) window.clearTimeout(metricsTimer);
  metricsTimer = null;
  if (!showMetrics.value || disposed || inspectionOpen.value) return;
  metricsTimer = window.setTimeout(() => {
    metricsTimer = null;
    void loadMetrics();
  }, 300);
}

watch(() => metricsSnapshot.value?.hash, (hash, previousHash) => {
  if (metricsTimer !== null) window.clearTimeout(metricsTimer);
  metricsTimer = null;
  printMetrics.invalidate();
  if (!hash || inspectionOpen.value) return;
  if (previousHash) scheduleMetrics();
  else void loadMetrics();
});

// Give 2D checks the worker without launching hidden CAD builds on each edit.
// Returning to 3D renders the current parameters, reusing any valid mesh cache.
watch(inspectionOpen, visible => {
  if (visible) inspectionLoaded.value = true;
  ++renderSeq;
  loading.value = false;
  if (visible) {
    cancelCameraMotion();
    finishParameterSettle();
    onCanvasPointerLeave();
    if (renderTimer !== null) window.clearTimeout(renderTimer);
    if (preloadTimer !== null) window.clearTimeout(preloadTimer);
    if (metricsTimer !== null) window.clearTimeout(metricsTimer);
    renderTimer = preloadTimer = metricsTimer = null;
    cancelPreviewTasks(["preview", "preload", "metrics"], true);
    printMetrics.invalidate();
  } else {
    onResize();
    void renderCurrent();
    scheduleMetrics();
  }
}, { flush: "post" });
watch([inspectionOpen, previewState, appMode, hasData], ([requested, state, mode, hasBoard]) => {
  if (!hasBoard || mode !== 'stencil' || (!requested && state !== 'rendering')) inspectionVisible.value = false;
}, { flush: 'post' });
function presentInspection() {
  if (inspectionOpen.value && hasData.value && appMode.value === 'stencil') inspectionVisible.value = true;
}


function massGrams(volMm3: number): number {
  return (volMm3 / 1000) * PLA_DENSITY_G_CM3;
}

function toggleMetrics() {
  if (showMetrics.value || (showModelTools.value && canUseModel.value)) showMetrics.value = !showMetrics.value;
}

function closeMetrics() {
  showMetrics.value = false;
  metricsButton.value?.focus({ preventScroll: true });
}

const metricsRows = computed(() => metricsPlan.value.map(({ filename, name, jigSide }) => ({
  filename,
  jigSide,
  label: exportPartLabel(name),
  color: colorHex(modelPalette.value.parts[name]),
  metric: metrics.value[filename],
})));
const metricsGroups = computed(() => {
  const rows = metricsRows.value;
  if (!bothJigSides.value) return [{ key: 'single', title: '', placement: undefined, rows }];
  const placement = metricsPlacement.value;
  return (['top', 'bottom', 'shared'] as const).flatMap(side => {
    const groupRows = rows.filter(row => row.jigSide === side);
    return groupRows.length ? [{
      key: side, title: side === 'shared' ? '' : t(`jigPrinting.${side}`),
      placement: side === 'shared' ? undefined : placement?.[side],
      rows: groupRows,
    }] : [];
  });
});

const totalMass = computed(() =>
  metricsRows.value.length > 0 && metricsRows.value.every(row => row.metric)
    ? metricsRows.value.reduce((total, row) => total + massGrams(row.metric.volume_mm3), 0)
    : null
);

// 视图快捷切换:front 正视 / top 俯视 / iso 等轴(保持当前缩放距离)
function setView(view: PreviewView) {
  const cam = camera.value;
  const ctrl = controls.value;
  if (!cam || !ctrl || inspectionOpen.value || selectedView.value === view) return;
  settleCameraControls();
  selectedView.value = view;
  cameraMotion = createPreviewCameraMotion(cameraOffset.copy(cam.position).sub(ctrl.target), view, performance.now());
  invalidate();
}

// 窗口尺寸变化
function onResize() {
  if (!renderer.value || !camera.value || !canvasEl.value) return;
  const container = canvasEl.value.parentElement!;
  const w = container.clientWidth;
  const h = container.clientHeight;
  if (w === 0 || h === 0) return;
  const r = renderer.value;
  const pixelRatio = previewPixelRatio();
  const ratioChanged = r.getPixelRatio() !== pixelRatio;
  const bufferChanged = canvasEl.value.width !== Math.floor(w * pixelRatio)
    || canvasEl.value.height !== Math.floor(h * pixelRatio);
  const aspectChanged = camera.value.aspect !== w / h;
  // Width animations can report the same rounded size near their soft landing.
  // Reassigning canvas dimensions clears/reallocates its buffer even at that size.
  if (!bufferChanged && !aspectChanged && !ratioChanged) return;
  if (bufferChanged || ratioChanged) r.setDrawingBufferSize(w, h, pixelRatio);
  if (aspectChanged) {
    camera.value.aspect = w / h;
    camera.value.updateProjectionMatrix();
  }
  invalidate();
}

// Observe the stable scene layer: sidebar movement only translates it, so no
// WebGL buffer allocation occurs on each animation frame. Window/toolbar height
// changes still resize the renderer through this observer.
let stopPreviewResize: (() => void) | null = null;

onMounted(() => {
  try { initThreeScene(); }
  catch (e) { sceneError.value = e instanceof Error ? e.message : String(e); }
  window.addEventListener("keydown", onMeasureKeyDown);
  if (canvasEl.value?.parentElement) {
    stopPreviewResize = observePreviewResize(canvasEl.value.parentElement, onResize);
  }
  if (store.pythonDetected) renderCurrent();
  scheduleInspectionWarmup();
  scheduleAssemblyWarmup();
});

onBeforeUnmount(() => {
  cancelPreviewTasks(["preview", "preload", "metrics"], true);
  disposed = true;
  clearSlotInteraction();
  cancelCameraMotion();
  ++cacheGeneration;
  ++renderSeq;
  printMetrics.dispose();
  if (metricsTimer !== null) window.clearTimeout(metricsTimer);
  if (renderTimer !== null) window.clearTimeout(renderTimer);
  window.removeEventListener("keydown", onMeasureKeyDown);
  if (hoverRafId !== null) cancelAnimationFrame(hoverRafId);
  hoverRafId = null;
  stopPreviewResize?.();
  stopPreviewResize = null;
  if (animationId.value !== null) cancelAnimationFrame(animationId.value);
  disposeMesh();
  clearStlCache(stlCache.value);
  stlCache.value = {};
  if (preloadTimer !== null) window.clearTimeout(preloadTimer);
  if (inspectionWarmupTimer !== null) window.clearTimeout(inspectionWarmupTimer);
  controls.value?.removeEventListener("change", onCameraChange);
  controls.value?.removeEventListener("start", onCameraInteraction);
  controls.value?.dispose();
  if (assemblyWarmupTimer !== null) window.clearTimeout(assemblyWarmupTimer);
  assemblyWarmup.forEach(disposeJigAssembly);
  assemblyWarmup = [];
  pcbEnvironment?.dispose();
  pcbEnvironment = null;
  renderer.value?.dispose();
  scene.value = null;
  camera.value = null;
  renderer.value = null;
  controls.value = null;
});

async function ensureStencilSizeReviewed(side?: JigPrintSide) {
  const result = await reviewStencilSizeForExport(store, async size => {
    try {
      const message = h('div', { class: 'stencil-review-content' }, [
        h('div', { class: 'stencil-review-dimensions' }, [
          h('span', { class: 'stencil-review-label' }, t('preview.reviewStencilSizeLabel') + (side ? ` · ${t(`jigPrinting.${side}`)}` : '')),
          h('div', { class: 'stencil-review-value' }, [
            h('strong', `${size.x} × ${size.y}`), h('span', 'mm'),
          ]),
        ]),
        h('p', { class: 'stencil-review-note' }, t('preview.reviewStencilSizeMessage')),
      ]);
      await ElMessageBox.confirm(message, t('preview.reviewStencilSizeTitle'), {
        confirmButtonText: t('preview.reviewStencilSizeContinue'), cancelButtonText: t('preview.reviewStencilSizeBack'),
        distinguishCancelAndClose: true, customClass: 'stencil-review-dialog', buttonSize: 'default',
        confirmButtonClass: 'stencil-review-confirm', cancelButtonClass: 'stencil-review-back',
      });
      return true;
    } catch (action) {
      if (action === 'cancel' && !disposed) {
        if (side) store.setJigPrinting(side);
        emit('reviewStencilSize');
      }
      return false;
    }
  }, () => !disposed && !store.gerberImporting, side);
  if (result === 'changed') ElMessage.warning(t('preview.reviewStencilSizeChanged'));
  return result === 'ready';
}

async function ensureOutlineReviewed() {
  const result = await reviewOutlineForExport(store, async size => {
    try {
      const message = h('div', { class: 'stencil-review-content' }, [
        h('div', { class: 'stencil-review-dimensions' }, [
          h('span', { class: 'stencil-review-label' }, t('gerber.estimatedSize')),
          h('div', { class: 'stencil-review-value' }, [
            h('strong', `${Number(size.x.toFixed(2))} × ${Number(size.y.toFixed(2))}`), h('span', 'mm'),
          ]),
        ]),
        h('p', { class: 'stencil-review-note' }, t('preview.reviewOutlineMessage')),
      ]);
      await ElMessageBox.confirm(message, t('preview.reviewOutlineTitle'), {
        appendTo: 'body', customClass: 'stencil-review-dialog', buttonSize: 'default',
        confirmButtonText: t('preview.reviewOutlineContinue'), cancelButtonText: t('preview.reviewOutlineBack'),
        confirmButtonClass: 'stencil-review-confirm', cancelButtonClass: 'stencil-review-back',
        distinguishCancelAndClose: true, closeOnClickModal: false,
      });
      return true;
    } catch (action) {
      if (action === 'cancel' && !disposed) emit('reviewBoardOutline');
      if (action === 'cancel' || action === 'close') return false;
      throw action;
    }
  }, () => !disposed && !store.gerberImporting);
  if (result === 'changed') ElMessage.warning(t('preview.reviewOutlineChanged'));
  return result === 'ready';
}

function currentExportPlan(fmt: ModelExportFormat) {
  const config = store.config;
  return modelExportPlan(config.appMode, fmt, !!config.stencilPadsTop.length, !!config.stencilPadsBottom.length, config);
}

const exportPartLabelKeys: Record<ModelExportPart['name'], string> = {
  base: 'preview.base', insert: 'preview.insert', cover: 'preview.cover',
  stencil_top: 'preview.stencilTop', stencil_bottom: 'preview.stencilBottom',
};
function exportPartLabel(name: ModelExportPart['name'], side?: ModelExportPart['jigSide']) {
  if (name === 'insert' && (side === 'shared' || reversibleJig.value)) return t('jigPrinting.sharedTray');
  const label = t(name === 'insert' && sharedStencil.value ? 'placement.dualPocketTray' : exportPartLabelKeys[name]);
  return side === 'top' || side === 'bottom' ? `${t(`jigPrinting.${side}`)} · ${label}` : label;
}

function checkPlacementForExport() {
  const status = placementExportState.value;
  if (separateJigs.value && status !== 'ready' && placementStatus.value === 'ready') {
    store.setJigPrinting(store.config.jigPrintSide === 'top' ? 'bottom' : 'top');
  }
  if (status === 'ready') return true;
  ElMessage.warning(t(status === 'incomplete' && bothJigSides.value ? 'jigPrinting.offsetPending' : placementWarnings[status]));
  return false;
}

async function chooseDxfKerfWidth(): Promise<number | null> {
  try {
    const { value } = await ElMessageBox.prompt(
      h('p', { class: 'export-name-note' }, t('preview.dxfKerfMessage')),
      t('preview.dxfKerfTitle'),
      {
        inputValue: String(lastDxfKerfWidthMm),
        inputType: 'number',
        appendTo: 'body',
        customClass: 'stencil-review-dialog',
        confirmButtonClass: 'stencil-review-confirm',
        cancelButtonClass: 'stencil-review-back',
        confirmButtonText: t('preview.exportNameConfirm'),
        cancelButtonText: t('preview.exportNameCancel'),
        closeOnClickModal: false,
        inputValidator: (input: string) => {
          const value = Number(input);
          return input.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 2
            || t('preview.dxfKerfInvalid');
        },
      },
    );
    lastDxfKerfWidthMm = Number(value);
    return lastDxfKerfWidthMm;
  } catch (action) {
    if (action === 'cancel' || action === 'close') return null;
    throw action;
  }
}

async function chooseExportProjectName(fmt: ModelExportFormat, parts: readonly ModelExportPart[]): Promise<string | null> {
  const message = h('div', [
    h('div', { class: 'export-scope' }, [
      h('div', { class: 'export-scope-heading' }, [
        h('strong', t('preview.exportScopeLabel')),
        h('span', { class: 'export-scope-count' }, t('preview.exportScopeCount', { count: parts.length, format: fmt.toUpperCase() })),
      ]),
      h('ul', { class: 'export-scope-parts', role: 'list' }, parts.map(({ name, filename, jigSide }) => h('li', { key: filename }, exportPartLabel(name, jigSide)))),
    ]),
    h('p', { class: 'export-name-note' }, t('preview.exportNameMessage')),
  ]);
  try {
    const { value } = await ElMessageBox.prompt(
      message,
      t("preview.exportNameTitle"),
      {
        inputValue: defaultExportName(store.gerberSourceFilename ?? store.config.gerberFilename),
        inputPlaceholder: t("preview.exportNamePlaceholder"),
        appendTo: 'body',
        customClass: "stencil-review-dialog preset-name-dialog",
        confirmButtonClass: 'stencil-review-confirm',
        cancelButtonClass: 'stencil-review-back',
        buttonSize: "default",
        confirmButtonText: t("preview.exportNameConfirm"),
        cancelButtonText: t("preview.exportNameCancel"),
        closeOnClickModal: false,
        inputValidator: (input: string) => {
          const name = input.trim();
          if (!name) return t("preview.exportNameRequired");
          return validExportName(name) || t("preview.exportNameInvalid");
        },
      },
    );
    return value.trim();
  } catch (action) {
    if (action === 'cancel' || action === 'close') return null;
    throw action;
  }
}

const exportCount = computed(() => {
  const step = exportProgress.value;
  return step?.phase === 'write' ? `${step.current}/${step.total}` : '';
});
const primaryExportFormat = computed(() => primaryStencilExportFormat(
  appMode.value, ui.stencilFabricationMode, ui.defaultExportFormat));
const exportBusyText = computed(() => {
  const step = exportProgress.value;
  return step?.phase === 'write' ? `${exportCount.value} · ${exportPartLabel(step.part, step.side)}`
    : t(step?.phase === 'commit' ? 'preview.finalizingExport' : 'preview.exporting');
});
const exportButtonLabel = computed(() => {
  if (activeExportFormat.value) return `${activeExportFormat.value.toUpperCase()} · ${exportBusyText.value}`;
  const action = `${t('preview.export')} ${primaryExportFormat.value.toUpperCase()}`;
  return exportState.value === 'success' ? `${t('preview.exportComplete')} · ${action}` : action;
});

// 导出 STL / STEP:先核对外形与钢网尺寸,再选目录并完整生成文件。
async function exportAll(fmt: ModelExportFormat) {
  if (disposed || exportDisabled.value) return;
  if (!checkPlacementForExport()) return;
  const reliefSide = missingJigRelief(store.config);
  if (reliefSide) {
    if (separateJigs.value && reliefSide !== 'shared') {
      store.setJigPrinting(reliefSide);
      ElMessage.warning(`${t(`jigPrinting.${reliefSide}`)} · ${t('relief.regionsRequired')}`);
    } else {
      ElMessage.warning(t('relief.regionsRequired'));
    }
    emit('reviewComponentRelief');
    return;
  }

  const parts = currentExportPlan(fmt);
  const snapshot = workSession.captureExport();
  const boardRevision = store.outlineReviewRevision;
  const sheetRevision = store.stencilSizeReviewRevision;
  const stillCurrent = () => !disposed && canUseModel.value && boardRevision === store.outlineReviewRevision
    && sheetRevision === store.stencilSizeReviewRevision && placementExportState.value === 'ready'
    && workSession.captureExport().every((value, index) => Object.is(value, snapshot[index]));
  const verifyCurrent = () => {
    if (stillCurrent()) return true;
    if (!disposed && checkPlacementForExport()) ElMessage.warning(t('preview.exportScopeChanged'));
    return false;
  };

  activeExportFormat.value = fmt;
  resetExport();
  workSession.exporting = true;
  try {
    if (!await ensureOutlineReviewed() || !verifyCurrent()) return;
    const sheets = separateJigs.value ? STENCIL_SIDES : [undefined];
    for (const side of sheets) if (!await ensureStencilSizeReviewed(side) || !verifyCurrent()) return;
    const dxfKerfWidth = fmt === 'dxf' ? await chooseDxfKerfWidth() : 0;
    if (dxfKerfWidth === null || !verifyCurrent()) return;
    const parentDir = await open({
      directory: true,
      multiple: false,
      title: fmt === "stl" ? t("preview.exportStl") : fmt === "step" ? t("preview.exportStep") : t("preview.exportDxf"),
    });
    if (!parentDir || Array.isArray(parentDir) || !verifyCurrent()) return;
    const projectName = await chooseExportProjectName(fmt, parts);
    if (!projectName || !verifyCurrent()) return;

    const readiness = exportReadiness(store, hasData.value, photoSizeMismatch.value);
    if (readiness !== 'ready') {
      if (readiness === 'outline') ElMessage.warning(t('preview.reviewOutlineChanged'));
      else if (readiness === 'sheet') ElMessage.warning(t('preview.reviewStencilSizeChanged'));
      else if (readiness in placementWarnings) checkPlacementForExport();
      return;
    }

    // Reuse preview bytes only when their part key matches this captured geometry.
    let exportParts = captureModelExportParts(store.config, parts, fmt === 'stl'
      ? (part, params) => {
        const cached = stlCache.value[part];
        return cached?.paramsHash === partHash(part, params) ? cached.bytes : undefined;
      } : undefined);
    if (fmt === 'dxf') {
      const dxfParts: typeof exportParts = [];
      for (const part of exportParts) {
        if (!stillCurrent()) return;
        const inspection = await generationTasks.run<ApertureInspection>(
          'inspect_stencil', {
            params: {
              ...part.params,
              dxf_kerf_compensation_mm: dxfKerfWidth,
              laser_cutting: true,
            },
            part: part.rust,
          }, 'preview');
        if (!verifyCurrent()) return;
        if (!inspection.openings.length) throw new Error(t('preview.dxfNoOpenings'));
        const bytes = new TextEncoder().encode(serializeStencilDxf(inspection.sheet?.openings ?? inspection.openings, inspection.sheet?.outline));
        dxfParts.push({ ...part, bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      }
      exportParts = dxfParts;
    }
    const needsTrayCheck = exportParts.some(({ name, params }) => name === 'insert' && (params.reversible_jig_tray
      || params.component_relief_regions.some(region => region.overhang) || params.component_relief_regions_peer.some(region => region.overhang)));
    if (appMode.value === 'jig' && (separateJigs.value || store.config.stencilPlacementEnabled || needsTrayCheck)) {
      const failed = await firstInvalidJigTray(exportParts,
        params => invoke<{ valid: boolean; error?: string }>('validate_component_relief', { params }), stillCurrent);
      if (!verifyCurrent()) return;
      if (failed) {
        ElMessage.error(`${exportPartLabel(failed.part, failed.side)} · ${failed.error || t('relief.regionsRequired')}`);
        return;
      }
    }
    const exportDir = await exportModels({ invoke, parentDir, name: projectName,
      parts: exportParts, active: stillCurrent,
      onProgress: step => { exportProgress.value = step; } });

    workSession.markExported(snapshot);
    if (!disposed && containerEl.value) {
      // The files exist even if the user has already moved on to a newer edit.
      // Only the current snapshot earns the button's completed state.
      if (!store.gerberImporting && !workSession.hasUnexportedChanges) completeExport();
      ElMessage.success({
        appendTo: containerEl.value,
        customClass: "model-export-success",
        message: t(fmt === 'stl' ? 'preview.exported' : fmt === 'step' ? 'preview.exportedStep' : 'preview.exportedDxf', { n: parts.length, dir: exportDir }),
        duration: 2800,
      });
    }
  } catch (e) {
    if (e instanceof ModelExportError) {
      if (e.cancelled && !e.cleanupError) {
        verifyCurrent();
        return;
      }
      const part = e.failedPart && exportPartLabel(e.failedPart, e.failedSide);
      const msg = e.failedPart
        ? t('preview.exportPartFailed', { part, n: e.completed, total: e.total, msg: String(e.originalError) })
        : String(e.originalError);
      ElMessage.error(t('preview.exportFailed', { msg }));
      if (e.cleanupError) ElMessage.warning(t('preview.exportCleanupFailed'));
    } else {
      ElMessage.error(t("preview.exportFailed", { msg: e instanceof Error ? e.message : String(e) }));
    }
  } finally {
    exportProgress.value = null;
    activeExportFormat.value = null;
    workSession.exporting = false;
  }
}

const partTabs = computed<Array<{ name: PreviewName; label: string; shortLabel?: string; narrowLabel?: string; color: string }>>(() => {
  if (appMode.value === "stencil") {
    const c = store.config;
    const tabs: Array<{ name: PartName; label: string; color: string }> = [];
    // 有焊盘的面才显示 tab(都没导入时显示顶层占位)
    if (c.stencilPadsTop.length > 0 || c.stencilPadsBottom.length === 0) {
      tabs.push({ name: "stencil_top", label: t("preview.stencilTop"), color: colorHex(modelPalette.value.parts.stencil_top) });
    }
    if (c.stencilPadsBottom.length > 0) {
      tabs.push({ name: "stencil_bottom", label: t("preview.stencilBottom"), color: colorHex(modelPalette.value.parts.stencil_bottom) });
    }
    return tabs;
  }
  return [
    { name: "insert" as PartName, label: exportPartLabel("insert"),
      shortLabel: reversibleJig.value ? t('jigPrinting.sharedTrayShort') : undefined,
      color: colorHex(modelPalette.value.parts.insert) },
    { name: "base" as PartName, label: t("preview.base"), narrowLabel: reversibleJig.value ? t('jigPrinting.baseShort') : undefined, color: colorHex(modelPalette.value.parts.base) },
    { name: "cover" as PartName, label: t("preview.cover"), narrowLabel: reversibleJig.value ? t('jigPrinting.coverShort') : undefined, color: colorHex(modelPalette.value.parts.cover) },
    { name: "assembly", label: t("preview.assembly"), color: colorHex(modelPalette.value.assembly) },
  ];
});

const singlePartTabs = computed(() => partTabs.value.filter(tab => tab.name !== "assembly"));

// 切换模式时重置 activePart 到该模式的第一个 tab
watch(appMode, (m) => {
  // The active-part watcher owns the one foreground render for this switch.
  // Invalidate background work here, but do not also schedule through the
  // geometry watcher. This prevents two Python requests racing on every mode
  // change while preserving the existing cache and preload behavior.
  ignoreNextModeGeometry = true;
  ++renderSeq;
  cancelPreviewTasks(["preload"], true);
  if (preloadTimer !== null) window.clearTimeout(preloadTimer);
  preloadTimer = null;
  inspectionOpen.value = false;
  activePart.value = m === "stencil" ? "stencil_top" : "insert";
  scheduleInspectionWarmup();
  scheduleAssemblyWarmup();
}, { flush: 'sync' });

// tab 列表变化(如重新导入 Gerber)后 activePart 不在列表时回退到第一个
watch(partTabs, (tabs) => {
  if (!tabs.some((tab) => tab.name === activePart.value)) {
    activePart.value = tabs[0]?.name ?? "stencil_top";
  }
});
</script>

<template>
  <div class="preview-wrapper" :class="{ 'is-dark': ui.resolvedTheme === 'dark' }" :style="paletteStyles">
    <div class="preview-header" :class="{ 'is-inspection': inspectionOpen, 'is-reversible': reversibleJig }">
      <div class="preview-modes" data-mode-motion="tools" role="group" :aria-label="t('preview.viewModes')">
        <LiquidSegmentTrack class="tab-group" :aria-label="t('preview.singleParts')">
          <button
            v-for="tab in singlePartTabs"
            :key="tab.name"
            class="tab-btn"
            :class="{ active: activePart === tab.name }"
            :aria-pressed="activePart === tab.name"
            :aria-label="inspectionOpen || tab.shortLabel || tab.narrowLabel ? tab.label : undefined"
            @click="activePart = tab.name"
          >
            <span class="tab-dot" :style="{ background: tab.color }" />
            <template v-if="inspectionOpen">
              <span class="tab-label-full">{{ tab.label }}</span>
              <span class="tab-label-short" aria-hidden="true">{{ t(tab.name === 'stencil_bottom' ? 'stencil.bottomShort' : 'stencil.topShort') }}</span>
            </template>
            <template v-else-if="tab.narrowLabel">
              <span class="fixture-label-full">{{ tab.label }}</span>
              <span class="fixture-label-short" aria-hidden="true">{{ tab.narrowLabel }}</span>
            </template>
            <template v-else>{{ tab.shortLabel ?? tab.label }}</template>
          </button>
        </LiquidSegmentTrack>
        <span class="mode-divider" aria-hidden="true" />
        <PreviewModeAction v-if="appMode === 'jig'" kind="assembly" :active="activePart === 'assembly'"
          :aria-label="t('preview.assembly')" :title="reversibleJig ? t('preview.assembly') : undefined"
          @activate="activePart = 'assembly'" />
        <PreviewModeAction v-else kind="inspection" :active="inspectionOpen" :disabled="!inspectionOpen && !canUseModel"
          @activate="inspectionOpen = !inspectionOpen" />
      </div>
      <div class="header-actions">
        <button v-if="!inspectionOpen" :class="{ 'is-complete': refreshCompleted }" class="action-btn"
          @click="refreshAll" :disabled="refreshing || !canUseModel || placementPending"
          :aria-busy="refreshing" :aria-label="t('preview.refresh')" v-app-tooltip="reversibleJig ? t('preview.refresh') : ''">
          <ActionStatusIcon :state="refreshState">
            <svg viewBox="0 0 16 16" width="14" height="14">
              <path d="M13 8a5 5 0 1 1-1.5-3.5M13 3v3h-3"
                fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </ActionStatusIcon>
          <span class="action-label" aria-hidden="true">
            <span :class="{ 'is-visible': refreshState === 'idle' }">{{ t('preview.refresh') }}</span>
            <span :class="{ 'is-visible': refreshState === 'busy' }">{{ t('preview.refreshing') }}</span>
            <span :class="{ 'is-visible': refreshState === 'success' }">{{ t('preview.refreshed') }}</span>
          </span>
        </button>
        <button v-if="!inspectionOpen" ref="metricsButton" :class="{ active: showMetrics }" class="action-btn" :aria-pressed="showMetrics" :disabled="!showMetrics && (!showModelTools || !canUseModel)" @click="toggleMetrics" :aria-label="t('preview.printInfo')" v-app-tooltip="t('preview.printInfo')">
          <svg viewBox="0 0 16 16" width="14" height="14">
            <path d="M8 1.5l5.5 3.1v6.8L8 14.5l-5.5-3.1V4.6zM8 8l5.5-3.1M8 8v6.5M8 8L2.5 4.9"
              fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
          </svg>
          <span class="metrics-action-label">{{ t('preview.printInfo') }}</span>
        </button>
        <div class="export-actions" :class="{ 'is-disabled': exportDisabled, 'is-complete': exportState === 'success' }" :aria-busy="exporting">
          <button class="action-btn primary export-default"
            :disabled="exportDisabled"
            v-app-tooltip="exportButtonLabel"
            :aria-label="exportButtonLabel"
            @click="exportAll(primaryExportFormat)">
            <ActionStatusIcon :state="exportState">
              <svg viewBox="0 0 16 16" width="14" height="14">
                <path d="M3 3v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6l-3-3H4a1 1 0 0 0-1 1zM6 3v3h4M8 8v3M6.5 9.5L8 11l1.5-1.5"
                  fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </ActionStatusIcon>
            <span class="action-label" aria-hidden="true">
              <span :class="{ 'is-visible': exportState === 'idle' }">{{ t('preview.export') }}</span>
              <span :class="{ 'is-visible': exportState === 'busy' && exportProgress?.phase !== 'commit' }">{{ t('preview.exporting') }}</span>
              <span :class="{ 'is-visible': exportState === 'busy' && exportProgress?.phase === 'commit' }">{{ t('preview.finalizingExport') }}</span>
              <span :class="{ 'is-visible': exportState === 'success' }">{{ t('preview.exportComplete') }}</span>
            </span>
          </button>
          <el-dropdown trigger="click" :disabled="exportDisabled" @command="(f: string | number | object) => exportAll(f as ModelExportFormat)">
            <button class="action-btn primary export-format-toggle" :disabled="exportDisabled" v-app-tooltip="t('preview.exportOptions')" :aria-label="t('preview.exportOptions')">
              <svg class="caret" viewBox="0 0 16 16" width="10" height="10">
                <path d="M4 6.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="stl" :disabled="exportDisabled">{{ t('preview.exportStl') }}</el-dropdown-item>
              <el-dropdown-item command="step" :disabled="exportDisabled">{{ t('preview.exportStep') }}</el-dropdown-item>
              <el-dropdown-item v-if="appMode === 'stencil'" command="dxf" :disabled="exportDisabled">{{ t('preview.exportDxf') }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
          </el-dropdown>
        </div>
        <span class="action-announcement" role="status">{{ exportProgress ? exportButtonLabel : !inspectionOpen && refreshCompleted ? t('preview.refreshed') : '' }}</span>
      </div>
    </div>

    <div v-if="showFixturePreviewPicker" class="fixture-preview-bar">
      <JigFixtureSidePicker context="preview" />
    </div>
    <div ref="containerEl" class="canvas-container" :class="{ measuring: measureMode, 'has-preview': hasPreview }">
      <div :inert="inspectionOpen || inspectionVisible" class="scene-layer" :data-mode-motion="!inspectionOpen && previewState === 'ready' ? 'scene' : undefined">
      <canvas
        ref="canvasEl"
        :class="{ 'is-slot-hovered': !!hoveredSlot }"
        :tabindex="showSharedSlots ? 0 : undefined"
        :aria-label="showSharedSlots ? t(selectedSlot ? slotLabelKey(selectedSlot) : 'placement.slotOverview') : undefined"
        :aria-keyshortcuts="showSharedSlots ? '1 2 Escape' : undefined"
        @pointerdown="onViewportPointerDown"
        @pointerup="onViewportPointerUp"
        @pointermove="onViewportPointerMove"
        @pointerleave="onViewportPointerLeave"
        @pointercancel="onViewportPointerLeave"
        @keydown="onSlotKeyDown"
      />
      <!-- 测量标签:直线/水平/垂直三色数值,定位由各线 3D 中点投影坐标定位 -->
      <div v-if="measureTags.length" class="measure-layer">
        <span
          v-for="tag in measureTags"
          :key="tag.id"
          class="measure-tag"
          :class="tag.kind"
          :style="{ left: tag.x + 'px', top: tag.y + 'px' }"
        >{{ tag.text }}</span>
      </div>
      </div>
      <div :inert="inspectionOpen || inspectionVisible" class="preview-overlays">
      <div v-if="showSharedSlots && slotLabel" ref="slotLabelLayer" class="slot-label-layer" aria-hidden="true">
        <span :key="slotLabel.side" ref="slotBadge" class="slot-position-badge" :class="slotLabel.side"
          :style="{ '--slot-badge-inset': SLOT_BADGE_INSET + 'px' }">
          <i class="slot-badge-dot" />{{ t(slotLabelKey(slotLabel.side)) }}
        </span>
      </div>
      <div v-if="showModelTools" class="viewport-dock">
        <div class="viewport-tools" role="group" :aria-label="t('preview.viewControls')" @pointerdown.stop @wheel.stop @dblclick.stop>
          <!-- 视图快捷切换 -->
          <div class="view-btns">
            <SlidingIndicator />
            <button class="view-btn" v-app-tooltip="t('preview.viewFront')" :aria-label="t('preview.viewFront')" :aria-pressed="selectedView === 'front'" @click="setView('front')">
              <svg viewBox="0 0 16 16" width="14" height="14">
                <rect x="3.5" y="3.5" width="9" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1.4" />
              </svg>
            </button>
            <button class="view-btn" v-app-tooltip="t('preview.viewTop')" :aria-label="t('preview.viewTop')" :aria-pressed="selectedView === 'top'" @click="setView('top')">
              <svg viewBox="0 0 16 16" width="14" height="14">
                <path d="M8 3.5l4.5 4.5L8 12.5 3.5 8z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
              </svg>
            </button>
            <button class="view-btn" v-app-tooltip="t('preview.viewIso')" :aria-label="t('preview.viewIso')" :aria-pressed="selectedView === 'iso'" @click="setView('iso')">
              <svg viewBox="0 0 16 16" width="14" height="14">
                <path d="M8 2l5.2 3v6L8 14l-5.2-3V5zM8 8l5.2-3M8 8L2.8 5M8 8v6"
                  fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
              </svg>
            </button>
          </div>
          <span class="viewport-tool-divider" aria-hidden="true" />
          <button ref="measureButton" class="action-btn" :aria-pressed="measureMode" :class="{ active: measureMode }" :disabled="activePart === 'assembly' || !!currentAssembly" @click="setMeasureMode(!measureMode)" v-app-tooltip="t(activePart === 'assembly' ? 'preview.measureSinglePart' : 'preview.measure')">
            <svg viewBox="0 0 16 16" width="14" height="14">
              <path d="M1.6 11.2L11.2 1.6l3.2 3.2-9.6 9.6zM4.4 8.4l1.6 1.6M6.8 6l1.6 1.6M9.2 3.6l1.6 1.6"
                fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            {{ t('preview.measure') }}
          </button>
        </div>
        <div class="viewport-hint" :class="{ 'measure-hint': measureMode }">
          <span v-if="currentAssembly" class="assembly-caption">{{ t(showSharedSlots ? 'placement.slotOverviewHint' : 'preview.assemblyHint') }}</span>
          {{ t(measureMode ? 'preview.measureHint' : 'preview.hint') }}
        </div>
      </div>
      <Transition name="preview-panel">
        <div v-if="showModelTools && activePart === 'assembly' && currentAssembly" class="assembly-explosion" @pointerdown.stop @wheel.stop>
          <div class="assembly-panel-heading">
            <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">
              <path d="m10 2 7 4-7 4-7-4 7-4ZM3 10l7 4 7-4M3 14l7 4 7-4" />
            </svg>
            <span>{{ t('preview.assemblyControls') }}</span>
            <button class="explosion-reset" v-app-tooltip="t('preview.resetAssembly')" :aria-label="t('preview.resetAssembly')" :disabled="explosionPercent === 0" @click="resetExplosion">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6a5 5 0 1 1 0 4M3 2v4h4" /></svg>
            </button>
          </div>
          <div class="explosion-label"><span>{{ t('preview.explodedView') }}</span><output>{{ Math.round(explosionPercent) }}<small>%</small></output></div>
          <el-slider :model-value="explosionPercent" @pointerdown.capture.left="explosionReset = null" @update:model-value="scrubExplosion" :aria-label="t('preview.explodedView')" :show-tooltip="false" />
          <div class="explosion-endpoints"><span>{{ t('preview.assembled') }}</span><span>{{ t('preview.explode') }}</span></div>
          <div class="assembly-layer-controls">
            <button role="switch" :aria-checked="showAssemblyPcb" class="assembly-layer-toggle" :class="{ 'is-on': showAssemblyPcb }" @click="showAssemblyPcb = !showAssemblyPcb">
              <span class="assembly-layer-dot pcb-dot" /><span>{{ t('preview.pcbBoard') }}</span>
              <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round">
                <path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5Z" /><circle cx="10" cy="10" r="2" /><path v-if="!showAssemblyPcb" d="m3 3 14 14" />
              </svg>
            </button>
            <button role="switch" :aria-checked="showAssemblyStencil" class="assembly-layer-toggle" :class="{ 'is-on': showAssemblyStencil }" v-app-tooltip="t(sharedStencil ? 'placement.sharedStencilHint' : 'preview.metalStencilHint')" @click="showAssemblyStencil = !showAssemblyStencil">
              <span class="assembly-layer-dot metal-dot" /><span>{{ t('preview.metalStencil') }}</span>
              <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round">
                <path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5Z" /><circle cx="10" cy="10" r="2" /><path v-if="!showAssemblyStencil" d="m3 3 14 14" />
              </svg>
            </button>
            <button v-if="hasRelief" role="switch" :aria-checked="inspectRelief" class="assembly-layer-toggle"
              :class="{ 'is-on': inspectRelief }" v-app-tooltip="t('relief.inspectHint')" @click="inspectRelief = !inspectRelief">
              <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true"><path d="m10 2 7 4-7 4-7-4 7-4ZM3 10l7 4 7-4M3 14l7 4 7-4" /></svg>
              <span>{{ t('relief.inspect3d') }}</span>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path v-if="inspectRelief" d="m3 8 3 3 7-7" /></svg>
            </button>
          </div>
        </div>
      </Transition>
      <!-- 测量面板:显示两个选中对象(可单独删除)+ 测量结果行 -->
      <Transition name="preview-panel"><div v-if="showModelTools && measureMode" class="measure-panel">
        <div class="measure-panel-head">{{ t('preview.measure') }}</div>
        <div v-if="!selA && !selB" class="measure-panel-empty">{{ t('preview.measurePickFirst') }}</div>
        <div v-if="selA" class="measure-sel-row">
          <span class="sel-badge badge-a">1</span>
          <div class="sel-info">
            <span class="sel-kind">{{ featureKindLabel(selA) }}</span>
            <span class="sel-detail" :title="featureInfo(selA)">{{ featureInfo(selA) }}</span>
          </div>
          <button type="button" class="sel-del" v-app-tooltip="t('preview.measureRemove')" :aria-label="t('preview.measureRemove')" @click="removeSelection(1)">
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true">
              <path d="m6 6 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <div v-if="selB" class="measure-sel-row">
          <span class="sel-badge badge-b">2</span>
          <div class="sel-info">
            <span class="sel-kind">{{ featureKindLabel(selB) }}</span>
            <span class="sel-detail" :title="featureInfo(selB)">{{ featureInfo(selB) }}</span>
          </div>
          <button type="button" class="sel-del" v-app-tooltip="t('preview.measureRemove')" :aria-label="t('preview.measureRemove')" @click="removeSelection(2)">
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true">
              <path d="m6 6 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <div v-if="measureRows.length" class="measure-results">
          <div v-for="(row, i) in measureRows" :key="i" class="measure-result-row">
            <span class="result-label">{{ row.label }}</span>
            <span class="result-value">{{ row.value }}</span>
          </div>
        </div>
      </div>
      </Transition>
      <!-- 空状态引导:无模型、无加载、无错误时显示(虚线卡片模拟拖放目标) -->
      <Transition name="preview-state">
      <div
        v-if="previewState === 'empty'"
        key="empty"
        class="empty-state"
      >
        <button type="button" class="empty-card" data-mode-motion="empty" @click="previewState === 'empty' && emit('pickGerber')"
          @dragover.prevent @drop.prevent="dropGerber">
          <svg viewBox="0 0 64 64" width="48" height="48" class="empty-icon" aria-hidden="true">
            <rect x="5" y="5" width="54" height="54" rx="11" fill="none" stroke="currentColor" stroke-width="4" stroke-dasharray="7,5" />
            <path d="M32 20v18M24 30l8 8 8-8" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" />
            <rect x="24" y="46" width="16" height="4" rx="2" fill="currentColor" opacity="0.55" />
          </svg>
          <span class="empty-line1">{{ t(appMode === 'stencil' ? 'preview.emptyLine1Stencil' : 'preview.emptyLine1') }}</span>
          <span class="empty-line2" :class="{ 'import-error': props.importError }">{{ props.importError || t(appMode === 'stencil' ? 'preview.emptyLine2Stencil' : 'preview.emptyLine2') }}</span>
        </button>
      </div>
      <div v-else-if="previewState === 'placement-pending'" key="placement-pending" class="stencil-setup-state">
        <div class="stencil-setup" @pointerdown.stop @wheel.stop @dblclick.stop>
          <svg viewBox="0 0 72 46" width="72" height="46" class="stencil-setup-diagram" aria-hidden="true">
            <rect x="6" y="5" width="60" height="36" rx="5" class="stencil-setup-sheet" />
            <path d="M12 11h1m46 0h1M12 35h1m46 0h1" class="stencil-setup-posts" />
            <rect v-for="(slot, index) in placementSetupSlots" :key="slot.side" :x="placementSetupSlots.length === 1 ? 26.5 : 15 + 23 * index" y="15"
              width="19" height="16" rx="2.5" class="stencil-setup-pocket" :class="[slot.side, { 'is-confirmed': slot.confirmed }]" />
          </svg>
          <div class="stencil-setup-copy" role="status">
            <h2>{{ t(placementSetupTitle) }}</h2>
            <p>{{ t(placementPreviewHint) }}</p>
            <ul class="stencil-setup-statuses">
              <li v-for="slot in placementSetupSlots" :key="slot.side" class="stencil-setup-chip"
                :class="[slot.side, { 'is-confirmed': slot.confirmed }]">
                <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
                  <path v-if="slot.confirmed" d="m2.5 6 2.2 2.2 4.8-4.7" />
                  <circle v-else cx="6" cy="6" r="3" />
                </svg>
                <span>{{ t(slot.label) }}</span>
                <span>{{ t(slot.confirmed ? 'placement.faceConfirmed' : 'placement.facePending') }}</span>
              </li>
            </ul>
          </div>
          <button type="button" class="stencil-setup-action" @click="emit('reviewStencilPlacement')">
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <path d="M13 8H3.5m0 0 3.7-3.7M3.5 8l3.7 3.7" />
            </svg>
            {{ t('placement.setupAction') }}
          </button>
        </div>
      </div>
      <div v-else-if="previewState === 'panel'" key="panel" class="overlay" role="status">{{ t('gerber.panelDialogTitle') }}</div>
      <div v-else-if="previewState === 'parsing' || previewState === 'checking' || previewState === 'rendering'" key="loading" class="overlay" role="status">
        <svg class="spin-icon" viewBox="0 0 16 16" width="20" height="20">
          <path d="M8 2a6 6 0 1 0 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        </svg>
        <span>{{ t(previewState === 'parsing' ? 'gerber.parsing' : previewState === 'checking' ? 'preview.checkingEngine' : 'preview.rendering') }}</span>
      </div>
      <div v-else-if="previewState === 'error'" key="error" class="overlay error" role="alert">
        <span tabindex="0" @pointerdown.stop @wheel.stop @dblclick.stop>{{ sceneError ? t('preview.renderFailed', { msg: sceneError }) : errorMsg }}</span>
      </div>
      <div v-else-if="previewState === 'unavailable'" key="warning" class="overlay warning" role="status">
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M8 2L1 14h14L8 2zM8 6v4M8 12v.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span>{{ t(store.pythonError ? 'python.unavailable' : 'preview.noPythonPreview') }}</span>
      </div>
      </Transition>
      <!-- 打印信息卡:体积/用料估算(懒加载,按当前参数缓存) -->
      <Transition name="preview-panel"><div v-if="showModelTools && showMetrics" class="metrics-card"
        :class="{ 'is-dual': bothJigSides }" :aria-busy="metricsLoading"
        @keydown.esc.stop.prevent="closeMetrics">
        <div class="metrics-head">
          <span>{{ t('preview.metricsTitle') }}</span>
          <span class="metrics-progress" role="status" :aria-label="metricsLoading ? t('preview.metricsLoading') : undefined">
            <svg v-if="metricsLoading" class="spin-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path d="M8 2a6 6 0 1 0 6 6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
            </svg>
          </span>
          <button type="button" class="metrics-close" v-app-tooltip="t('preview.metricsClose')" :aria-label="t('preview.metricsClose')" @click="closeMetrics">
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true">
              <path d="m6 6 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <div class="metrics-body">
          <div v-for="group in metricsGroups" :key="group.key" class="metrics-group">
            <h3 v-if="group.title" class="metrics-group-title">{{ group.title }}</h3>
            <p v-if="group.placement && group.placement !== 'ready'" class="metrics-placement-note" role="status">
              {{ t(group.placement === 'incomplete' ? 'preview.metricsPlacementPending' : placementWarnings[group.placement]) }}
            </p>
            <ul v-else class="metrics-list">
              <li v-for="row in group.rows" :key="row.filename" class="metrics-row">
                <span class="metrics-dot" :style="{ background: row.color }" />
                <span class="metrics-label" :title="row.label">{{ row.label }}</span>
                <span class="metrics-val">
                  <span v-if="metricsLoading" class="metrics-placeholder" aria-hidden="true" />
                  <template v-else-if="row.metric">{{ (row.metric.volume_mm3 / 1000).toFixed(2) }} <span class="metric-unit">cm³</span><span class="metric-separator"> · </span>{{ massGrams(row.metric.volume_mm3).toFixed(1) }} <span class="metric-unit">g</span></template>
                  <template v-else>—</template>
                </span>
              </li>
            </ul>
          </div>
          <div class="metrics-foot">
            <span>{{ t('preview.total') }}</span>
            <span class="metrics-total">
              <span v-if="metricsLoading" class="metrics-placeholder is-total" aria-hidden="true" />
              <template v-else-if="totalMass !== null">{{ totalMass.toFixed(1) }} <span class="metric-unit">g</span></template>
              <template v-else>—</template>
            </span>
          </div>
          <div class="metrics-note">{{ t('preview.metricsDensity') }}</div>
        </div>
      </div>
      </Transition>
      </div>
      <div class="inspection-surface" :class="{ presented: inspectionVisible }" :inert="!inspectionOpen || !inspectionVisible">
        <StencilInspection v-if="appMode === 'stencil' && hasData && inspectionLoaded" style="inset: 0"
          :active="inspectionOpen" :side="activePart === 'stencil_bottom' ? 'bottom' : 'top'" @presentable="presentInspection" />
      </div>
      <div v-if="showViewWait" class="view-wait" role="status">{{ t(inspectionOpen ? 'inspection.loading' : 'preview.rendering') }}</div>
    </div>
  </div>
</template>

<style scoped>
.preview-wrapper {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* Sidebar motion never changes the WebGL backing buffer width. The scene and
   its projected labels slide together, retaining accurate pointer coordinates. */
.scene-layer {
  position: absolute;
  inset: 0;
  transform: translateX(calc(var(--preview-inset, 0px) / 2));
}
.preview-overlays {
  position: absolute;
  inset: 0 0 0 var(--preview-inset, 0px);
  container: preview-controls / size;
  display: grid;
  grid-template: minmax(0, 1fr) auto / minmax(0, 1fr);
  pointer-events: none;
}
/* Keep the floating panels inside the space left above the dock, including when text wraps. */
.preview-overlays > :is(.measure-panel, .metrics-card, .assembly-explosion) {
  grid-area: 1 / 1 / 2 / 2;
  pointer-events: auto;
  max-height: calc(100% - 24px);
}
.is-layout-animating .scene-layer {
  transition: transform var(--sidebar-duration) var(--sidebar-ease);
}
.is-layout-animating :is(.preview-header, .fixture-preview-bar) {
  transition: margin-left var(--sidebar-duration) var(--sidebar-ease);
}
.is-layout-animating .preview-overlays {
  transition: left var(--sidebar-duration) var(--sidebar-ease);
}

.fixture-preview-bar {
  margin-left: var(--preview-inset, 0px); display: flex; align-items: center; padding: 5px 16px;
  padding-left: calc(var(--sidebar-toggle-width, 24px) + 8px);
  background: var(--surface-raised); border-bottom: 1px solid var(--surface-line);
}

/* Header */
.preview-header {
  margin-left: var(--preview-inset, 0px);
  flex: 0 0 auto;
  min-height: 56px;
  background: var(--surface-raised);
  border-bottom: 1px solid var(--surface-line);
  padding: 10px 16px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
  box-shadow: none;
  z-index: 1;
}

/* Use the width left after the sidebar, not the outer window width. */
.preview-header.is-reversible { container: reversible-preview-header / inline-size; }
@container reversible-preview-header (max-width: 710px) {
  .preview-header.is-reversible .preview-modes { gap: 6px; }
  .preview-header.is-reversible .tab-btn { padding-inline: 7px; gap: 4px; }
  .preview-header.is-reversible .assembly-mode-btn { padding-inline: 8px; }
  .preview-header.is-reversible .header-actions { gap: 5px; }
  .preview-header.is-reversible .header-actions > .action-btn { padding-inline: 7px; }
  .preview-header.is-reversible .header-actions > .action-btn .action-label,
  .preview-header.is-reversible .metrics-action-label { display: none; }
}
@container reversible-preview-header (max-width: 540px) {
  .preview-header.is-reversible .assembly-mode-btn > :deep(span:not([aria-hidden])),
  .preview-header.is-reversible .export-default .action-label { display: none; }
  .preview-header.is-reversible .export-default { padding-inline: 8px; }
}

.fixture-label-short { display: none; }
@container reversible-preview-header (max-width: 465px) {
  .preview-header.is-reversible .fixture-label-full { display: none; }
  .preview-header.is-reversible .fixture-label-short { display: inline; }
}

/* The 2D header keeps the layer switch and navigation quiet beside Export. */
.preview-header.is-inspection {
  min-height: 48px;
  padding-block: 7px;
  padding-inline: 12px;
  gap: 8px;
  container: inspection-preview-header / inline-size;
}
.preview-header.is-inspection .preview-modes { gap: 6px; }
.preview-header.is-inspection .tab-btn { padding: 4px 7px; }
.preview-header.is-inspection .tab-label-short { display: none; }
.preview-header.is-inspection .assembly-mode-btn.active {
  min-height: 30px;
  padding: 5px 8px;
  border-color: transparent;
  background: transparent;
  color: var(--text-secondary);
}
.preview-header.is-inspection .assembly-mode-btn.active:hover:enabled {
  background: var(--bg-overlay-l1);
  color: var(--interaction-ink, var(--bg-brand));
}
@container inspection-preview-header (max-width: 470px) {
  .preview-header.is-inspection .tab-label-full { display: none; }
  .preview-header.is-inspection .tab-label-short { display: inline; }
}

/* Tab Group */
.preview-modes {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1 1 auto;
  flex-wrap: wrap;
  min-width: 0;
}

.tab-group {
  position: relative;
  isolation: isolate;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-full);
  background: var(--surface-well);
  max-width: 100%;
}

.tab-btn {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: none;
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-tertiary);
  font-size: 12px;
  font-weight: var(--font-weight-medium);
  cursor: pointer;
  transition: var(--control-transition);
  font-family: inherit;
  white-space: nowrap;
}

.tab-btn:hover:not(.active) {
  background: var(--bg-overlay-l1);
  color: var(--text-secondary);
}

.tab-btn.active {
  background: transparent;
  color: var(--text-default);
}
.tab-btn.active .tab-dot { transform: scale(1.2); }

.mode-divider {
  width: 1px;
  height: 18px;
  background: var(--surface-line);
  flex-shrink: 0;
}

.assembly-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 12px;
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: var(--font-weight-medium);
  white-space: nowrap;
  cursor: pointer;
  transition: var(--control-transition);
}
.assembly-mode-btn:disabled { cursor: default; }
.assembly-mode-btn:hover:enabled:not(.active) { background: var(--surface-well); color: var(--interaction-ink, var(--bg-brand)); }
.assembly-mode-btn.active {
  background: var(--status-success-surface-l1);
  border-color: color-mix(in srgb, var(--bg-brand) 24%, transparent);
  color: var(--interaction-ink, var(--bg-brand));
}
.tab-btn:focus-visible, .assembly-mode-btn:focus-visible {
  outline: 2px solid var(--interaction-ink, var(--bg-brand));
  outline-offset: 2px;
}

.tab-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  flex-shrink: 0;
  transition: transform var(--motion-fast) var(--ease-out);
}

/* Header Actions */
.header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex-wrap: wrap;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border: 1px solid transparent;
  border-radius: var(--radius-full);
  background: var(--surface-well);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: var(--font-weight-medium);
  cursor: pointer;
  transition: var(--control-transition);
  font-family: inherit;
}

.action-btn:hover:enabled {
  background: var(--surface-selected);
  border-color: var(--surface-line);
  color: var(--text-default);
  box-shadow: none;
}

.action-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.action-label { display: inline-grid; white-space: nowrap; text-align: center; }
.action-label > span { grid-area: 1 / 1; visibility: hidden; opacity: 0; transform: translateY(3px); transition: opacity 150ms var(--ease-out), transform 220ms var(--ease-out), visibility 150ms; }
.action-label > .is-visible { visibility: visible; opacity: 1; transform: translateY(0); }
.action-btn.is-complete:not(.primary) { color: var(--status-success-default); background: var(--status-success-surface-l1); border-color: color-mix(in srgb, var(--status-success-default) 18%, transparent); }
.action-announcement { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
.preview-panel-enter-active { transition: opacity 220ms ease, transform 260ms var(--ease-out); }
.preview-panel-leave-active { transition: opacity 140ms ease, transform 160ms ease; pointer-events: none; }
.preview-panel-enter-from, .preview-panel-leave-to { opacity: 0; transform: translateY(6px); }
.preview-state-enter-active { transition: opacity 180ms var(--ease-out); }
.preview-state-leave-active { transition: opacity 120ms ease; }
.preview-state-enter-from, .preview-state-leave-to { opacity: 0; }
.preview-overlays > .preview-panel-leave-active,
.preview-overlays > .preview-panel-leave-active *,
.preview-state-leave-active,
.preview-state-leave-active * { pointer-events: none !important; }

/* Output uses the skin's auxiliary accent. */
.action-btn.primary {
  background: var(--brand-accent);
  border-color: var(--brand-accent);
  color: var(--text-onaccent, var(--text-onbrand));
}

.action-btn.primary:hover:enabled {
  background: var(--brand-accent-hover);
  border-color: var(--brand-accent-hover);
  color: var(--text-onaccent, var(--text-onbrand));
}

.action-btn svg {
  color: inherit;
}

.export-actions { position: relative; display: inline-flex; align-items: stretch; border-radius: var(--radius-full); transition: var(--control-transition); }
.export-actions::after {
  content: '';
  position: absolute;
  inset: -3px;
  border: 1px solid color-mix(in srgb, var(--brand-accent) 52%, transparent);
  border-radius: inherit;
  pointer-events: none;
  opacity: 0;
  transition: opacity var(--motion-fast) var(--ease-out);
}
.export-actions.is-complete::after { opacity: 1; }
.export-actions :deep(.el-dropdown) { display: inline-flex; }
.export-actions .action-btn { --button-press-scale: 1; }
/* Both halves move together so the split button never opens a gap. */
@media (hover: hover) and (pointer: fine) {
  .export-actions:not(.is-disabled):hover { translate: 0 -1px; box-shadow: 0 3px 9px color-mix(in srgb, var(--brand-accent) 20%, transparent), inset 0 1px rgba(255, 255, 255, .18); }
}
.export-actions:not(.is-disabled):active { scale: .97; translate: 0 0; box-shadow: none; transition-duration: var(--motion-press); transition-timing-function: var(--ease-out); }
.export-default { border-radius: var(--radius-full) 0 0 var(--radius-full); }
.export-format-toggle { height: 100%; padding-inline: 7px; border-left-color: rgba(255,255,255,.25) !important; border-radius: 0 var(--radius-full) var(--radius-full) 0; }
.export-format-toggle .caret { margin: 0; }

.action-btn .caret {
  margin-left: -2px;
  opacity: 0.8;
}

/* Keep the toolbar clear of the contextual hint even when it needs another line. */
.viewport-dock {
  grid-area: 2 / 1;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  padding: 6px 12px 12px;
  min-width: 0;
}
.viewport-tools {
  align-self: center;
  z-index: 6;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  max-width: 100%;
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--surface-raised) 88%, transparent);
  backdrop-filter: blur(16px);
  box-shadow: 0 6px 24px rgba(25, 40, 34, .09), inset 0 1px var(--surface-highlight);
  pointer-events: auto;
  user-select: none;
}
.viewport-tools .view-btns {
  position: relative;
  isolation: isolate;
  border: none;
  padding: 0;
  background: transparent;
  --selection-background: var(--control-selection-surface);
  --selection-border: color-mix(in srgb, var(--interaction-ink) 14%, transparent);
  --selection-shadow: none;
}
.viewport-tools .view-btn { width: 32px; height: 30px; }
.viewport-tools .view-btn { position: relative; z-index: 1; }
.viewport-tools .view-btn[aria-pressed="true"],
.viewport-tools .view-btn[aria-pressed="true"]:hover {
  color: var(--interaction-ink);
  background: transparent;
  box-shadow: none;
}
.viewport-tools .action-btn { min-height: 30px; white-space: nowrap; }
.viewport-tool-divider { width: 1px; height: 18px; background: var(--surface-line); }
.viewport-tools button:focus-visible { outline: 2px solid var(--interaction-ink, var(--bg-brand)); outline-offset: 2px; }

.view-btns {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-full);
  background: var(--surface-well);
  box-shadow: none;
}

.view-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 24px;
  border: none;
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: var(--control-transition);
}

.view-btn:hover:enabled {
  background: var(--surface-selected);
  color: var(--text-default);
  box-shadow: var(--shadow-control);
}

.spinning {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

/* Canvas:背景用径向渐变模拟"工作台"顶光,模型区有纵深感 */
.inspection-surface { position: absolute; inset: 0 0 0 var(--preview-inset, 0px); z-index: 11;
  opacity: 0; visibility: hidden; transition: opacity 160ms ease-in-out, visibility 0s 160ms; }
.inspection-surface.presented { opacity: 1; visibility: visible; transition-delay: 0s; }
.view-wait { position: absolute; z-index: 12; top: 12px; right: 12px; padding: 5px 10px;
  border-radius: var(--radius-control); background: var(--surface-raised); color: var(--text-secondary); font-size: 12px; pointer-events: none; }
.canvas-container {
  isolation: isolate;
  flex: 1 1 auto;
  min-height: 0;
  position: relative;
  overflow: hidden;
  background: radial-gradient(100% 85% at 50% 36%, #FCFDFC 0%, #EEF2EF 64%, #E6EBE7 100%);
}

/* Keep this passive notice in the visible work area, below the window controls. */
.canvas-container :deep(.model-export-success) {
  position: absolute;
  left: calc(50% + var(--preview-inset, 0px) / 2);
  max-width: calc(100% - var(--preview-inset, 0px) - 32px);
  pointer-events: none;
}
.canvas-container :deep(.model-export-success .el-message__content) {
  min-width: 0;
  overflow-wrap: anywhere;
}

.is-dark .canvas-container {
  background: radial-gradient(100% 85% at 50% 36%, #2B332E 0%, #202722 64%, #191F1B 100%);
}

canvas {
  display: block;
  width: 100%;
  height: 100%;
}

/* 测量模式:光标改为十字,提示可点选 */
.canvas-container.measuring canvas {
  cursor: crosshair;
}

canvas.is-slot-hovered { cursor: pointer; }
canvas:focus-visible { outline: 2px solid var(--interaction-ink); outline-offset: -2px; }
.slot-label-layer { position: absolute; inset: 0; pointer-events: none; overflow: hidden; }
.slot-position-badge {
  position: absolute; display: inline-flex; align-items: center; gap: 5px;
  max-inline-size: calc(100% - 2 * var(--slot-badge-inset));
  padding: 4px 8px; overflow-wrap: anywhere;
  border: 1px solid var(--surface-line); border-radius: var(--radius-full);
  background: var(--surface-raised); color: var(--text-default);
  font-size: 11px; font-weight: 600; line-height: 1.35;
  animation: slot-badge-reveal var(--motion-fast) var(--ease-out) both;
}
.slot-position-badge.top { --slot-color: var(--measure-selection-a); }
.slot-position-badge.bottom { --slot-color: var(--measure-selection-b); }
.slot-badge-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--slot-color); }
@keyframes slot-badge-reveal {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) { .slot-position-badge { animation: none; } }

/* 测量文字层:不影响鼠标交互,标签由 3D 中点投影坐标定位 */
.measure-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}

.measure-tag {
  position: absolute;
  transform: translate(-50%, -50%);
  padding: 2px 8px;
  border-radius: 5px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  line-height: 16px;
  white-space: nowrap;
  background: var(--bg-elevated, rgba(255, 255, 255, 0.92));
  border: 1px solid;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.1);
  font-weight: var(--font-weight-strong, 600);
}

/* 三色距离标签:直线(绿)/水平(琥珀)/垂直(蓝),文字与边框同线色 */
.measure-tag.direct {
  color: var(--measure-direct-text, #0f8a5f);
  border-color: var(--measure-direct, #15a877);
}

.measure-tag.horizontal {
  color: var(--measure-horizontal-text, #a8641c);
  border-color: var(--measure-horizontal, #d9913d);
}

.measure-tag.vertical {
  color: var(--measure-vertical-text, #3d5e80);
  border-color: var(--measure-vertical, #4c6f94);
}

.is-dark .measure-tag.direct {
  color: var(--measure-direct-text, #3bc494);
}

.is-dark .measure-tag.horizontal {
  color: var(--measure-horizontal-text, #e8b06a);
}

.is-dark .measure-tag.vertical {
  color: var(--measure-vertical-text, #8fb0d6);
}

.is-dark .measure-tag {
  background: rgba(30, 30, 32, 0.92);
}

/* 预览态(悬停边长/橡皮筋实时距离):虚线边框提示未确认 */
.measure-tag.preview {
  border-style: dashed;
  opacity: 0.92;
}

/* 测量面板:左上角,显示选中对象与结果 */
.measure-panel {
  position: absolute;
  top: 12px;
  left: 36px;
  width: 232px;
  max-width: calc(100% - 48px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius-popover);
  corner-shape: var(--corner-shape);
  background: var(--surface-raised);
  border: 1px solid var(--surface-line);
  box-shadow: var(--shadow-float);
  z-index: 5;
  user-select: none;
}

.measure-panel-head {
  font-size: var(--body-md-font-size);
  line-height: var(--body-md-line-height);
  font-weight: var(--font-weight-strong, 600);
  color: var(--text-default);
}

.measure-panel-empty {
  font-size: var(--body-sm-font-size);
  color: var(--text-tertiary);
  line-height: var(--body-sm-line-height);
}

.measure-sel-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-control);
  background: var(--surface-well);
}

.sel-badge {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  color: #fff;
  font-size: 10px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* 槽位配色与 3D 高亮一致:1=橙,2=蓝 */
.sel-badge.badge-a {
  background: var(--measure-selection-a);
}

.sel-badge.badge-b {
  background: var(--measure-selection-b);
}

.sel-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.sel-kind {
  font-size: var(--body-sm-font-size);
  line-height: var(--body-sm-line-height);
  font-weight: var(--font-weight-strong);
  color: var(--text-default);
}

.sel-detail {
  font-size: var(--body-sm-font-size);
  line-height: var(--body-sm-line-height);
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sel-del, .metrics-close {
  --button-press-scale: .92;
  flex: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--radius-inner);
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: var(--control-transition);
}

.sel-del:hover, .metrics-close:hover {
  background: var(--control-selection-surface);
  color: var(--text-default);
}

.sel-del:focus-visible, .metrics-close:focus-visible {
  outline: 2px solid var(--interaction-border);
  outline-offset: 2px;
}

.measure-results {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--surface-line);
}

.measure-result-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--body-sm-font-size);
  line-height: var(--body-sm-line-height);
}

.result-label {
  color: var(--text-tertiary);
}

.result-value {
  color: var(--text-default);
  font-variant-numeric: tabular-nums;
  font-weight: var(--font-weight-strong, 600);
  text-align: right;
}

/* 空状态引导:虚线卡片模拟拖放目标 */
.empty-state {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

.empty-card {
  pointer-events: auto;
  cursor: pointer;
  font: inherit;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 36px 56px;
  border: 1.5px solid var(--surface-line);
  border-radius: 20px;
  background: color-mix(in srgb, var(--surface-raised) 82%, transparent);
  box-shadow: var(--shadow-card), inset 0 1px var(--surface-highlight);
}

.is-dark .empty-card {
  background: color-mix(in srgb, var(--surface-raised) 88%, transparent);
}

.empty-icon {
  color: var(--interaction-ink, var(--bg-brand));
  margin-bottom: 6px;
}

.empty-line1 {
  margin: 0;
  font-size: 13px;
  font-weight: var(--font-weight-medium, 500);
  color: var(--text-secondary);
}

.empty-line2 {
  margin: 0;
  font-size: 11px;
  color: var(--text-tertiary);
}

/* A shared sheet needs two confirmed locations before a real tray can render. */
.stencil-setup-state {
  position: absolute;
  inset: 0;
  display: grid;
  justify-items: center;
  align-items: safe center;
  padding: 14px;
  overflow: auto;
  pointer-events: auto;
}
.stencil-setup {
  width: min(100%, 328px);
  box-sizing: border-box;
  padding: 22px 20px 18px;
  display: grid;
  justify-items: center;
  gap: 14px;
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-16, 16px);
  background: var(--surface-raised);
  color: var(--text-default);
  text-align: center;
}
.stencil-setup .top { --setup-slot: var(--measure-selection-a); }
.stencil-setup .bottom { --setup-slot: var(--measure-selection-b); }
.stencil-setup-diagram { color: var(--text-secondary); }
.stencil-setup-sheet { fill: var(--surface-well); stroke: var(--surface-line); stroke-width: 1.25; }
.stencil-setup-posts { stroke: currentColor; stroke-width: 1.25; stroke-linecap: round; opacity: .55; }
.stencil-setup-pocket { fill: none; stroke: currentColor; stroke-width: 1.2; stroke-dasharray: 2.5 2; }
.stencil-setup-pocket.is-confirmed { fill: color-mix(in srgb, var(--setup-slot) 16%, var(--surface-well)); stroke: var(--setup-slot); stroke-dasharray: none; }
.stencil-setup-copy { display: grid; justify-items: center; gap: 6px; min-width: 0; }
.stencil-setup h2 { margin: 0; font-size: 16px; line-height: 1.35; font-weight: var(--font-weight-strong, 600); }
.stencil-setup p { margin: 0; font-size: 12px; line-height: 1.5; color: var(--text-secondary); }
.stencil-setup-statuses { padding: 0; margin: 6px 0 0; display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; list-style: none; }
.stencil-setup-chip {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 24px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface-well);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.3;
}
.stencil-setup-chip svg, .stencil-setup-action svg { flex: none; fill: none; stroke: currentColor; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
.stencil-setup-chip.is-confirmed { color: var(--text-default); }
.stencil-setup-chip.is-confirmed svg { color: var(--setup-slot); }
.stencil-setup-action {
  min-height: 34px;
  padding: 5px 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-control, 8px);
  background: var(--surface-raised);
  color: var(--interaction-ink, var(--bg-brand));
  font: inherit;
  font-size: 12px;
  font-weight: var(--font-weight-strong, 600);
  cursor: pointer;
  transition: background 160ms var(--ease-out);
}
.stencil-setup-action:hover { background: var(--surface-well); }
.stencil-setup-action:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  .stencil-setup-action { transition: none; }
}

/* Overlays */
.overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: rgba(245, 245, 245, 0.88);
  color: var(--text-secondary);
  font-size: 13px;
  pointer-events: none;
  backdrop-filter: blur(4px);
}

.is-dark .overlay {
  background: rgba(29, 35, 31, 0.88);
}

.canvas-container.has-preview .overlay {
  background: rgba(245, 245, 245, 0.28);
  backdrop-filter: blur(1px);
}

.is-dark .canvas-container.has-preview .overlay {
  background: rgba(35, 35, 37, 0.3);
}

.overlay.warning {
  color: var(--status-warning-default);
}

.overlay.error {
  color: var(--status-error-default);
  background: var(--scrim);
}

/* 崩溃诊断是多行文本(引擎路径 + 日志尾部),需保留换行并可滚动 */
.overlay.error span {
  pointer-events: auto;
  white-space: pre-wrap;
  word-break: break-word;
  text-align: left;
  line-height: 1.55;
  max-width: 86%;
  max-height: 80%;
  overflow: auto;
  padding: 0 12px;
}
.overlay.error span:focus-visible { outline: 2px solid currentColor; outline-offset: 4px; border-radius: var(--radius-6); }

.spin-icon {
  color: var(--interaction-ink, var(--bg-brand));
  animation: spin 1s linear infinite;
}

/* Viewport Hint */
.viewport-hint {
  max-width: 100%;
  overflow-wrap: anywhere;
  background: rgba(38, 38, 38, 0.72);
  color: rgba(255, 255, 255, 0.88);
  font-size: 10px;
  padding: 4px 10px;
  border-radius: var(--radius-6);
  pointer-events: none;
  font-family: var(--font-family-default);
  border: 1px solid rgba(255,255,255,.12);
}

.measure-hint { align-self: flex-start; }

.assembly-caption {
  display: block;
  margin-bottom: 6px;
  opacity: 0.86;
}

.assembly-explosion {
  position: absolute;
  right: 20px;
  top: 50%;
  translate: 0 -50%;
  transition: translate 280ms var(--ease-out), max-height 280ms var(--ease-out);
  width: 176px;
  max-width: calc(100% - 40px);
  overflow-x: hidden;
  overflow-y: auto;
  padding: 14px 16px 12px;
  border: 1px solid var(--surface-line);
  border-radius: 20px;
  background: color-mix(in srgb, var(--surface-raised) 88%, transparent);
  backdrop-filter: blur(20px);
  box-shadow: 0 8px 32px rgba(25, 40, 34, 0.06), inset 0 1px var(--surface-highlight);
  pointer-events: auto;
  font-size: 11px;
}
/* Position uses translate so a card can give way while its enter/leave
   transform still runs. Only the capped scroll area changes layout. */
.assembly-explosion.preview-panel-enter-active { transition: opacity 220ms ease, transform 260ms var(--ease-out), translate 280ms var(--ease-out), max-height 280ms var(--ease-out); }
.assembly-explosion.preview-panel-leave-active { transition: opacity 140ms ease, transform 160ms ease, translate 280ms var(--ease-out), max-height 280ms var(--ease-out); }
.assembly-panel-heading { display: flex; align-items: center; gap: 7px; color: var(--text-secondary); font-weight: 600; margin-bottom: 18px; }
.assembly-panel-heading > svg { color: var(--interaction-ink, var(--bg-brand)); }
.explosion-reset {
  margin-left: auto;
  width: 24px;
  height: 24px;
  padding: 0;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: var(--control-transition);
}
.explosion-reset:hover { background: var(--bg-overlay-l1); color: var(--interaction-ink, var(--bg-brand)); }
.explosion-label { display: flex; align-items: baseline; justify-content: space-between; color: var(--text-secondary); }
.explosion-label output { min-inline-size: 4.5ch; text-align: end; color: var(--interaction-ink, var(--bg-brand)); font-size: 16px; font-weight: 500; font-variant-numeric: tabular-nums; }
.explosion-label small { font-size: 10px; margin-left: 2px; opacity: .65; }
/* Keep the full 36px pointer target inside the panel at either endpoint. */
.assembly-explosion :deep(.el-slider) { box-sizing: border-box; padding-inline: 4px; height: 28px; }
.assembly-explosion :deep(.el-slider__runway) { height: 3px; background: var(--bg-overlay-l3); }
.assembly-explosion :deep(.el-slider__bar) { height: 3px; }
.assembly-explosion :deep(.el-slider__button-wrapper) { top: -16.5px; }
.assembly-explosion :deep(.el-slider__button) { width: 11px; height: 11px; border: 3px solid var(--surface-raised); background: var(--bg-brand); box-shadow: 0 0 0 1px var(--surface-line), 0 2px 5px rgba(25,40,34,.15); }
.explosion-endpoints { display: flex; justify-content: space-between; color: var(--text-tertiary); font-size: 10px; }
.assembly-layer-controls { margin-top: 14px; padding-top: 8px; border-top: 1px solid var(--surface-line); display: grid; gap: 3px; }
.assembly-layer-toggle { display: flex; align-items: center; gap: 8px; width: 100%; padding: 8px 4px; background: transparent; border: none; border-radius: 8px; color: var(--text-tertiary); font: inherit; text-align: left; cursor: pointer; transition: var(--control-transition); }
.assembly-layer-toggle:hover { background: var(--bg-overlay-l1); }
.assembly-layer-toggle.is-on { color: var(--text-secondary); }
.assembly-layer-toggle > svg { margin-left: auto; opacity: .5; }
.assembly-layer-toggle > svg { transition: opacity var(--motion-fast) var(--ease-out), scale var(--motion-release) var(--ease-settle); }
.assembly-layer-toggle.is-on > svg { opacity: 1; }
.assembly-layer-toggle:active > svg { scale: .9; }
.assembly-layer-toggle.is-on > svg { color: var(--interaction-ink, var(--bg-brand)); opacity: 1; }
.assembly-layer-dot { width: 7px; height: 7px; border-radius: 50%; opacity: .3; }
.assembly-layer-toggle.is-on .assembly-layer-dot { opacity: 1; }
.pcb-dot { background: var(--model-pcb); }
.metal-dot { background: var(--model-metal); }
.assembly-layer-toggle:focus-visible, .explosion-reset:focus-visible { outline: 2px solid var(--interaction-ink, var(--bg-brand)); outline-offset: 2px; }

/* Print information shares the output accent. */
.action-btn.active {
  background: var(--brand-accent);
  border-color: var(--brand-accent);
  color: var(--text-onaccent, var(--text-onbrand));
}

.action-btn.active:hover {
  background: var(--brand-accent-hover);
  border-color: var(--brand-accent-hover);
}

/* 打印信息卡(浮层):体积 / 用料估算 */
.metrics-card {
  position: absolute;
  top: 12px;
  right: 12px;
  width: 224px;
  max-width: calc(100% - 24px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--surface-raised);
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-popover);
  corner-shape: var(--corner-shape);
  box-shadow: var(--shadow-float);
  z-index: 10;
  font-family: var(--font-family-default);
}

.metrics-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--body-md-font-size);
  line-height: var(--body-md-line-height);
  font-weight: var(--font-weight-strong);
  color: var(--text-default);
  padding: 8px 12px 6px;
  border-bottom: 1px solid var(--surface-line);
}

.metrics-card.is-dual { width: 264px; }

.metrics-card.is-dual .metrics-body { padding-top: 8px; }

.metrics-group + .metrics-group {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--surface-line);
}

.metrics-group-title {
  margin: 0 0 4px;
  font-size: var(--body-sm-font-size);
  line-height: var(--body-sm-line-height);
  font-weight: var(--font-weight-strong);
  color: var(--text-default);
}

.metrics-placement-note {
  margin: 0;
  font-size: var(--body-sm-font-size);
  line-height: var(--body-sm-line-height);
  color: var(--text-secondary);
}

.metrics-body {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  padding: 4px 12px 12px;
}

.metrics-progress {
  display: inline-flex;
  align-items: center;
  width: 12px;
  height: 12px;
  margin-left: auto;
  margin-right: 8px;
}

.metrics-placeholder {
  display: inline-block;
  vertical-align: middle;
  width: 88px;
  height: 9px;
  border-radius: var(--radius-full);
  background: var(--surface-line);
}
.metrics-placeholder.is-total { width: 40px; }

.metrics-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.metrics-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--body-sm-font-size);
  line-height: var(--body-sm-line-height);
}

.metrics-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  flex-shrink: 0;
}

.metrics-label {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-secondary);
}

.metrics-val {
  color: var(--text-default);
  font-family: var(--font-family-metric);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.metric-unit, .metric-separator {
  color: var(--text-tertiary);
  font-weight: var(--font-weight-default);
}

.metrics-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--surface-line);
  font-size: var(--body-md-font-size);
  line-height: var(--body-md-line-height);
}

.metrics-total {
  font-weight: var(--font-weight-strong);
  color: var(--text-brand);
  font-family: var(--font-family-metric);
  font-variant-numeric: tabular-nums;
}

.metrics-note {
  margin-top: 8px;
  font-size: var(--body-sm-font-size);
  color: var(--text-tertiary);
  line-height: var(--body-sm-line-height);
}

/* The sidebar can leave only 440px for the preview even in a wide window.
   Size these cards from that actual viewport, retaining space for its tools. */
@container preview-controls (max-width: 540px) {
  .measure-panel:has(~ .metrics-card), .measure-panel ~ .metrics-card {
    max-height: calc(50% - 18px);
  }
  .measure-panel ~ .metrics-card {
    top: calc(50% + 6px);
  }
}

/* Material estimates and assembly controls share the right edge. Keeping their
   scroll areas separate also prevents overlap in shorter windows. */
.assembly-explosion:has(~ .metrics-card), .assembly-explosion ~ .metrics-card {
  max-height: calc(50% - 18px);
}
.assembly-explosion:has(~ .metrics-card) {
  translate: 0 6px;
}
@container preview-controls (max-height: 430px) {
  .metrics-body { padding-bottom: 8px; }
  .metrics-note { margin-top: 6px; }
  .assembly-explosion:has(~ .metrics-card) { padding-block: 8px; }
  .assembly-explosion:has(~ .metrics-card) .assembly-panel-heading {
    margin-bottom: 5px;
    line-height: 1.3;
  }
}
</style>
