<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfigStore } from '../stores/config';
import { photoOutlinePath, useStencilPhotoStore } from '../stores/stencil-photo';
import { photoView } from '../lib/stencil-align/photo-view';
import type { JigPrintSide } from '../lib/component-relief';
import { exportsBothJigSides, isSeparateJig } from '../lib/jig-printing';
import { placementExportStatus } from '../lib/export-readiness';
import { activeBoardPlacement, boardOutlineForPlacement, isValidPlacement, MAX_PLACEMENT_OFFSET, placeBoardRing, sharedSlotProfile, sharedStencilSheetActive, sheetReferenceRing, stencilPlacementStatus, STENCIL_SIDES, suggestedSharedWindowGap, type BoardPlacement, type QuarterTurn } from '../lib/stencil-placement';
import InlineHelp from './InlineHelp.vue';
import MotionCollapse from './MotionCollapse.vue';
import SlidingIndicator from './SlidingIndicator.vue';

const StencilPhotoDialog = defineAsyncComponent(() => import('./StencilPhotoDialog.vue'));
const store = useConfigStore();
const photoStore = useStencilPhotoStore();
const { t } = useI18n();
const id = useId();
const c = computed(() => store.config);
const dialogOpen = ref(false);
const placementSection = ref<HTMLElement | null>(null);
const manualControls = ref<HTMLElement | null>(null);
const photoControls = ref<HTMLElement | null>(null);
const photoReference = computed(() => photoStore.reference);
const referenceUrl = ref<string | null>(null);
watch(() => photoReference.value?.blob, (blob, _, onCleanup) => {
  referenceUrl.value = null;
  if (!blob || typeof window === 'undefined') return;
  const url = URL.createObjectURL(blob);
  referenceUrl.value = url;
  onCleanup(() => URL.revokeObjectURL(url));
}, { immediate: true });
const referenceView = computed(() => {
  const photo = photoReference.value;
  return photo ? photoView(photo.width, photo.height, photo.quarter) : null;
});
const referenceRings = computed(() => {
  const photo = photoReference.value;
  if (!photo || !photoStore.matchesSheet) return [];
  const outline = boardOutlineForPlacement(c.value);
  return photo.sides.flatMap(side => {
    const pose = c.value.stencilPlacements[side];
    if (!isValidPlacement(pose)) return [];
    const path = photoOutlinePath(photo, outline, side, pose);
    return path ? [{ side, path }] : [];
  });
});
async function reveal(mayFocus = () => true, lip?: { slider: HTMLElement | null; max: number }) {
  const section = placementSection.value;
  const sidebar = section?.closest<HTMLElement>('.app-sidebar');
  if (!section || !sidebar) return;
  const problem = placementExportStatus(store, !!photoReference.value && !photoStore.matchesSheet, true);
  if ((problem === 'incomplete' || problem === 'photo-size-changed')
    && (shared.value || (!isSeparateJig(c.value) && exportsBothJigSides(c.value))) && mayFocus()) {
    const current = c.value.jigPrintSide;
    const pending = (side: JigPrintSide) => !!drafts.value[side] || !isValidPlacement(c.value.stencilPlacements[side]);
    const missing = STENCIL_SIDES.find(pending);
    if (missing && !pending(current)) {
      chooseSide(missing);
      await nextTick();
      if (!section.isConnected) return;
    }
  }
  const photo = problem === 'photo-size-changed' && photoReference.value ? photoControls.value : null;
  let grip: HTMLElement | null = null;
  if (problem === 'not-enough-grip') {
    grip = section.querySelector<HTMLButtonElement>('.gap-notice button');
    // Widening the lip cannot recover contact lost because a slot is too close to the edge.
    if (!grip && lip?.slider && stencilPlacementStatus({ ...c.value, stencilLip: lip.max }) === 'ready') grip = lip.slider;
  }
  const manual = c.value.stencilPlacementEnabled ? manualControls.value : null;
  const anchor = photo ?? grip ?? manual ?? section;
  const target = photo?.querySelector<HTMLButtonElement>('.photo-reference') ?? grip
    ?? photo?.querySelector<HTMLButtonElement>('.photo-open')
    ?? manual?.querySelector<HTMLInputElement>('.placement-offsets input')
    ?? section.querySelector<HTMLButtonElement>('.placement-entry');
  const top = sidebar.scrollTop + anchor.getBoundingClientRect().top - sidebar.getBoundingClientRect().top - 22;
  sidebar.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  if (mayFocus()) target?.focus({ preventScroll: true });
}
defineExpose({ reveal });
const QUARTERS: QuarterTurn[] = [0, 1, 2, 3];

const placement = computed(() => activeBoardPlacement(c.value));
const shared = computed(() => sharedStencilSheetActive(c.value));
const compact = computed(() => sharedSlotProfile(c.value).compact);
const gapSuggestion = computed(() => suggestedSharedWindowGap(c.value));
const status = computed(() => stencilPlacementStatus(c.value));
const sharedPocketWarning = computed(() => {
  if (!shared.value || store.stencilPlacementHasDrafts) return null;
  if (status.value === 'orientation-mismatch') return 'placement.orientationMismatch';
  if (status.value === 'pockets-overlap') return 'placement.pocketsOverlap';
  return null;
});
const confirmedCount = computed(() => STENCIL_SIDES.filter(side => isValidPlacement(c.value.stencilPlacements[side])).length);
const entryState = computed(() => !c.value.stencilPlacementEnabled ? 'off'
  : (shared.value ? confirmedCount.value === STENCIL_SIDES.length && !store.stencilPlacementHasDrafts : !!placement.value)
    && status.value === 'ready' ? 'ready' : 'pending');
const entryLabel = { off: 'placement.entryOff', ready: 'placement.entryOn', pending: 'placement.entryPending' } as const;

// Shared-sheet edits are drafts until explicitly confirmed per face. This
// leaves the last valid tray usable while preventing a guessed centred pose.
const drafts = computed(() => store.stencilPlacementDrafts);
const centered: BoardPlacement = { x: 0, y: 0, quarter: 0 };
const activeDraft = computed(() => drafts.value[c.value.jigPrintSide]);
const displayed = computed(() => shared.value ? activeDraft.value ?? placement.value ?? centered : placement.value ?? centered);
const updateNeeded = computed(() => (shared.value || exportsBothJigSides(c.value)) && (!!activeDraft.value || !placement.value));
function toggle() {
  if (c.value.stencilPlacementEnabled && shared.value) {
    for (const side of STENCIL_SIDES) store.setStencilPlacementDraft(side, null);
    store.setSharedStencilSheet(false);
    if (!isSeparateJig(c.value)) c.value.stencilPlacementEnabled = false;
    return;
  }
  c.value.stencilPlacementEnabled = !c.value.stencilPlacementEnabled;
}
function toggleShared() {
  const enabled = !shared.value;
  store.setSharedStencilSheet(enabled, enabled ? photoStore.confirmedPlacements : undefined);
  // Also works if the running development view still holds the previous store action.
  if (enabled && !c.value.stencilPlacementEnabled) c.value.stencilPlacementEnabled = true;
}
function applySuggestedGap() {
  const value = gapSuggestion.value;
  if (value !== null) c.value.windowGap = value;
}
function chooseSide(side: JigPrintSide) {
  store.setJigPrinting(side);
}
function edit(patch: Partial<BoardPlacement>) {
  const value = { ...displayed.value, ...patch };
  if (shared.value) store.setStencilPlacementDraft(c.value.jigPrintSide, value);
  else store.setStencilPlacement(c.value.jigPrintSide, value);
}
function updateOffset(axis: 'x' | 'y', value: number | null | undefined) {
  if (typeof value === 'number' && Number.isFinite(value)) edit({ [axis]: value });
}
function confirmSide() {
  if (!updateNeeded.value || !isValidPlacement(displayed.value)) return;
  store.setStencilPlacement(c.value.jigPrintSide, displayed.value);
}

/** Show both opening locations in the same reference view as the photo. */
const plan = computed(() => {
  const sx = c.value.stencilSizeX, sy = c.value.stencilSizeY;
  const scale = Math.min(220 / sx, 120 / sy);
  const front = boardOutlineForPlacement(c.value);
  const sides = shared.value ? STENCIL_SIDES : [c.value.jigPrintSide];
  const boards = sides.flatMap(side => {
    const active = c.value.jigPrintSide === side;
    const pose = shared.value ? drafts.value[side] ?? c.value.stencilPlacements[side] : displayed.value;
    if (!pose) return [];
    const ring = shared.value ? sheetReferenceRing(front, side, pose) : placeBoardRing(front, side, pose);
    return [{ side, active, pending: shared.value ? !!drafts.value[side] : !placement.value,
      path: `M${ring.map(([x, y]) => `${(x * scale).toFixed(2)},${(-y * scale).toFixed(2)}`).join('L')}Z`,
      x: pose.x * scale, y: (shared.value && pose.stencilFlipped ? pose.y : -pose.y) * scale }];
  });
  return { sheet: { x: -sx / 2 * scale, y: -sy / 2 * scale, width: sx * scale, height: sy * scale }, boards };
});
</script>

<template>
  <section v-if="c.appMode === 'jig'" ref="placementSection" class="placement-section jig-feature-card" :class="{ 'is-enabled': c.stencilPlacementEnabled }" :aria-label="t('placement.title')">
    <div class="jig-feature-header">
      <InlineHelp :id="`${id}-offset-help`" topic="placementOffset" :label="t('placement.title')">
        <span class="section-title">{{ t('placement.title') }}</span>
        <template #trailing>
          <span class="entry-state" :class="`state-${entryState}`" aria-live="polite">{{ t(entryLabel[entryState]) }}</span>
        </template>
      </InlineHelp>
      <button type="button" class="placement-entry jig-feature-entry" role="switch" :aria-checked="c.stencilPlacementEnabled"
        :aria-labelledby="`${id}-entry-title`" :aria-describedby="`${id}-hint`" :aria-controls="`${id}-settings`" @click="toggle">
        <span class="entry-art" aria-hidden="true">
          <svg viewBox="0 0 32 32" width="32" height="32">
            <rect class="entry-sheet" x="4" y="6" width="24" height="20" rx="2.5" />
            <path class="entry-centre" d="M13 16h6m-3-3v6" />
            <g class="entry-board">
              <path d="M10 11h10l2 2v8H10z" />
              <path d="M13 15h2m-2 3h2m2-3h2m-2 3h2" />
            </g>
          </svg>
        </span>
        <span class="entry-copy">
          <span :id="`${id}-entry-title`" class="entry-title">{{ t('placement.enabled') }}</span>
          <span :id="`${id}-hint`" class="entry-hint">{{ t('placement.entryHint') }}</span>
        </span>
        <span class="entry-switch" aria-hidden="true"><span class="entry-thumb">
          <svg viewBox="0 0 12 12" width="12" height="12"><path d="m3 6 2 2 4-4" /></svg>
        </span></span>
      </button>
    </div>
    <InlineHelp :id="`${id}-shared-help`" class="shared-mode jig-feature-option" topic="placementShared" :label="t('placement.sharedSheet')">
      <label :id="`${id}-shared-label`" :for="`${id}-shared-switch`" class="field-label shared-label">{{ t('placement.sharedSheet') }}</label>
      <template #trailing>
        <button :id="`${id}-shared-switch`" type="button" class="shared-entry" role="switch" :aria-checked="shared"
          :aria-labelledby="`${id}-shared-label`" :aria-controls="`${id}-settings`" @click="toggleShared">
          <span class="entry-switch" aria-hidden="true"><span class="entry-thumb">
            <svg viewBox="0 0 12 12" width="12" height="12"><path d="m3 6 2 2 4-4" /></svg>
          </span></span>
        </button>
      </template>
      <template #control>
        <p v-if="shared" class="shared-hint">{{ t('placement.sharedEntryHint') }}</p>
      </template>
    </InlineHelp>
    <MotionCollapse lazy :id="`${id}-settings`" :open="c.stencilPlacementEnabled">
      <div class="placement-settings jig-feature-body">
        <p v-if="compact" class="placement-note" role="status">{{ t('placement.compactFrame') }}</p>
        <div v-if="sharedPocketWarning" class="gap-notice" role="status">
          <p class="placement-note">{{ t(sharedPocketWarning) }}</p>
        </div>
        <div v-if="gapSuggestion !== null" class="gap-notice" role="status">
          <p class="placement-note">{{ t('placement.gapSuggestion') }}</p>
          <button class="photo-button" type="button" @click="applySuggestedGap">{{ t('placement.applyGap', { gap: gapSuggestion.toFixed(2) }) }}</button>
        </div>

        <InlineHelp :id="`${id}-manual-help`" class="placement-subgroup" topic="placementManual" :label="t('placement.manualTitle')">
          <span class="field-label">{{ t('placement.manualTitle') }}</span>
          <template #control>
            <div ref="manualControls" class="placement-controls">
              <span v-if="shared" :id="`${id}-side`" class="field-label">{{ t('placement.printSide') }}</span>
              <div v-if="shared" class="side-picker" role="group" :aria-labelledby="`${id}-side`">
                <SlidingIndicator />
                <button v-for="side in (['top', 'bottom'] as const)" :key="side" type="button" class="side-button"
                  :class="{ active: c.jigPrintSide === side }" :aria-pressed="c.jigPrintSide === side" @click="chooseSide(side)">
                  <span>{{ t(`relief.${side}`) }}</span>
                  <small v-if="shared" class="side-state" :class="{ ready: c.stencilPlacements[side] && !drafts[side] }">
                    {{ t(c.stencilPlacements[side] && !drafts[side] ? 'placement.faceConfirmed' : 'placement.facePending') }}
                  </small>
                </button>
              </div>

              <svg v-if="!photoReference || activeDraft" class="placement-plan" viewBox="-130 -72 260 144" role="img" :aria-label="t('placement.planLabel')">
                <rect v-bind="plan.sheet" class="plan-sheet" rx="2" />
                <path d="M-8 0H8M0-8V8" class="plan-centre" />
                <g v-for="board in plan.boards" :key="board.side" class="plan-face" :class="[board.side, { active: board.active, pending: board.pending }]">
                  <path :d="board.path" class="plan-board" />
                  <text v-if="shared" :x="board.x" :y="board.y" class="plan-face-label" text-anchor="middle" dominant-baseline="central">{{ t(`relief.${board.side}`) }}</text>
                  <circle v-else-if="placement" :cx="board.x" :cy="board.y" r="2.2" class="plan-marker" />
                </g>
              </svg>

              <div class="field-row placement-offsets">
                <div class="field">
                  <label :for="`${id}-x`" class="field-label">{{ t('placement.offsetX') }}</label>
                  <el-input-number :id="`${id}-x`" class="offset-input" :model-value="displayed.x" :value-on-clear="displayed.x"
                    :min="-MAX_PLACEMENT_OFFSET" :max="MAX_PLACEMENT_OFFSET" :step="0.1" :precision="2" size="default"
                    @update:model-value="updateOffset('x', $event)" />
                </div>
                <div class="field">
                  <label :for="`${id}-y`" class="field-label">{{ t('placement.offsetY') }}</label>
                  <el-input-number :id="`${id}-y`" class="offset-input" :model-value="displayed.y" :value-on-clear="displayed.y"
                    :min="-MAX_PLACEMENT_OFFSET" :max="MAX_PLACEMENT_OFFSET" :step="0.1" :precision="2" size="default"
                    @update:model-value="updateOffset('y', $event)" />
                </div>
              </div>
              <span :id="`${id}-rotation`" class="field-label">{{ t('placement.rotation') }}</span>
              <div class="rotation-picker" role="group" :aria-labelledby="`${id}-rotation`">
                <SlidingIndicator />
                <button v-for="quarter in QUARTERS" :key="quarter" type="button" class="side-button"
                  :class="{ active: displayed.quarter === quarter }" :aria-pressed="displayed.quarter === quarter"
                  @click="edit({ quarter })">{{ quarter * 90 }}°</button>
              </div>

              <p v-if="updateNeeded" class="placement-note">{{ t(shared ? 'placement.sharedManualHint' : 'jigPrinting.offsetPending') }}</p>
              <p v-else-if="!shared && !placement && !photoReference" class="placement-note">{{ t('placement.pendingNote') }}</p>
              <div v-if="updateNeeded" class="confirm-controls">
                <button type="button" class="photo-button confirm-face" @click="confirmSide">
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="m3.5 8 3 3 6-6" /></svg>
                  {{ t('placement.confirmCurrentFace') }}
                </button>
                <button v-if="activeDraft" type="button" class="photo-button" @click="store.setStencilPlacementDraft(c.jigPrintSide, null)">{{ t('placement.cancel') }}</button>
              </div>
            </div>
          </template>
        </InlineHelp>

        <InlineHelp :id="`${id}-photo-help`" class="placement-subgroup" topic="placementPhoto" :label="t('placement.photoTitle')">
          <span class="field-label">{{ t('placement.photoTitle') }}</span>
          <template #control>
            <div ref="photoControls" class="placement-controls">
              <button v-if="photoReference" type="button" class="photo-reference" @click="dialogOpen = true">
                <svg v-if="referenceUrl && referenceView" class="photo-reference-image" :viewBox="referenceView.viewBox" aria-hidden="true">
                  <g :transform="referenceView.transform">
                    <image :href="referenceUrl" :width="photoReference.width" :height="photoReference.height" />
                    <path v-for="ring in referenceRings" :key="ring.side" class="photo-reference-ring" :class="ring.side" :d="ring.path" />
                  </g>
                </svg>
                <span class="photo-reference-summary">
                  <span class="photo-reference-copy">
                    <strong>{{ t('placement.photoPreview') }}</strong>
                    <small v-if="!photoStore.matchesSheet">{{ t('placement.photoSizeChanged') }}</small>
                    <small v-else>{{ t('placement.editPhotoPlacement') }}</small>
                  </span>
                  <svg class="photo-reference-arrow" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                    <path d="m7 5 5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </span>
              </button>
              <button v-else type="button" class="photo-button photo-open" @click="dialogOpen = true">
                <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                  <path d="M3 6.5h3l1.5-2h5L14 6.5h3v9H3z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
                  <circle cx="10" cy="11" r="2.8" fill="none" stroke="currentColor" stroke-width="1.3" />
                </svg>
                <span>{{ t('placement.fromPhoto') }}</span>
                <svg class="photo-reference-arrow" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                  <path d="m7 5 5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>
          </template>
        </InlineHelp>
      </div>
    </MotionCollapse>
    <StencilPhotoDialog v-if="dialogOpen" v-model="dialogOpen" :shared-sheet="shared" />
  </section>
</template>

<style scoped>
.section-title { color: var(--text-default); font-size: var(--body-md-font-size); font-weight: 600; }
.entry-state { color: var(--text-tertiary); font-size: 10px; line-height: 1.6; transition: color var(--motion-fast) var(--ease-out); }
.entry-state.state-ready { color: var(--interaction-ink); }
.entry-state.state-pending { color: var(--text-secondary); }
.placement-entry { --button-press-scale: .99; display: flex; align-items: center; gap: 11px; width: 100%; min-height: 56px; padding: 5px 3px; border: 0; border-radius: var(--radius-control); corner-shape: var(--corner-shape); background: transparent; color: var(--text-default); font: inherit; text-align: start; cursor: pointer; transition: var(--control-transition); }
.placement-entry:focus-visible, .shared-entry:focus-visible, .side-button:focus-visible, .photo-button:focus-visible { outline: 2px solid var(--interaction-border); outline-offset: -1px; }
.entry-art { display: grid; place-items: center; flex: 0 0 40px; width: 40px; height: 44px; border-radius: var(--radius-control); background: color-mix(in srgb, var(--interaction-border) 9%, var(--surface-raised)); color: var(--interaction-ink); }
.entry-art svg { fill: none; stroke: currentColor; stroke-width: 1.3; stroke-linecap: round; stroke-linejoin: round; }
.entry-sheet { fill: color-mix(in srgb, currentColor 9%, transparent); }
.entry-centre { opacity: .64; }
.entry-board { fill: var(--surface-raised); transition: transform var(--motion-selection) var(--ease-settle); }
.entry-copy { display: flex; flex: 1; flex-direction: column; min-width: 0; gap: 4px; overflow-wrap: anywhere; }
.entry-title { font-size: var(--body-sm-font-size); font-weight: 600; line-height: 1.5; }
.entry-hint { color: var(--text-secondary); font-size: 10px; line-height: 1.6; }
.entry-switch { display: flex; align-items: center; flex: 0 0 38px; width: 38px; height: 24px; padding: 3px; box-sizing: border-box; border: 1px solid color-mix(in srgb, var(--text-tertiary) 35%, var(--surface-line)); border-radius: var(--radius-full); background: var(--surface-well); transition: background-color var(--motion-panel) var(--ease-out), border-color var(--motion-fast) var(--ease-out); }
.entry-thumb { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; background: var(--text-tertiary); color: var(--surface-raised); transition: transform var(--motion-selection) var(--ease-selection), background-color var(--motion-fast) var(--ease-out); }
.entry-thumb svg { fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; opacity: 0; transition: opacity var(--motion-fast) var(--ease-out); }
@media (hover: hover) and (pointer: fine) {
  .placement-entry:hover { background: var(--surface-well); }
}
.placement-entry[aria-checked='true'] .entry-board { transform: translate(4px, 2px); }
[role='switch'][aria-checked='true'] .entry-switch { border-color: var(--interaction-border); background: var(--interaction-border); }
[role='switch'][aria-checked='true'] .entry-thumb { transform: translateX(14px); background: var(--surface-raised); color: var(--interaction-ink); }
[role='switch'][aria-checked='true'] .entry-thumb svg { opacity: 1; }
.shared-entry { display: grid; place-items: center; min-width: 44px; min-height: 34px; padding: 0; border: 0; border-radius: var(--radius-control); background: transparent; cursor: pointer; }
.shared-label { display: block; cursor: pointer; }
.shared-hint { margin: 1px 0 0; color: var(--text-secondary); font-size: 11px; line-height: 1.5; }
.placement-settings { display: flex; flex-direction: column; gap: 12px; }
.placement-subgroup { padding-top: 10px; border-top: 1px solid var(--surface-line); }
.placement-subgroup:first-child { padding-top: 0; border-top: 0; }
.placement-controls { display: grid; gap: 7px; min-width: 0; margin-top: 6px; }
.field-label { color: var(--text-default); font-size: var(--body-sm-font-size); font-weight: 600; }
.placement-controls > .field-label, .placement-offsets .field-label { margin: 0; font-size: 11px; color: var(--text-secondary); line-height: 1.5; }
.placement-offsets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.placement-offsets > .field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.offset-input { width: 100%; font-variant-numeric: tabular-nums; }
.offset-input :deep(:is(.el-input-number__decrease, .el-input-number__increase)) { width: 24px; }
.offset-input :deep(.el-input__wrapper) { padding-inline: 26px; }
.side-picker, .rotation-picker { --selection-radius: var(--radius-inner); --selection-shadow: none; position: relative; isolation: isolate; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3px; padding: 4px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); corner-shape: var(--corner-shape); background: var(--surface-well); }
.rotation-picker { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.side-button { position: relative; z-index: 1; min-width: 0; min-height: 32px; padding: 6px; border: 0; border-radius: var(--radius-inner); corner-shape: var(--corner-shape); background: transparent; color: var(--text-secondary); font: inherit; font-size: var(--body-sm-font-size); overflow-wrap: anywhere; cursor: pointer; transition: var(--control-transition); }
.side-button.active { color: var(--interaction-ink); font-weight: 600; }
.side-button:hover:not(.active) { color: var(--text-default); background: var(--bg-overlay-l1); }
@media (hover: hover) and (pointer: fine) {
  .placement-entry:hover { border-color: var(--interaction-border); background: color-mix(in srgb, var(--interaction-border) 10%, var(--surface-raised)); }
  .shared-entry:hover .entry-switch { border-color: var(--interaction-border); }
}
@media (prefers-reduced-motion: reduce) {
  .entry-board { transition: none; }
  .entry-thumb { transition-property: background-color; }
}
.placement-plan { display: block; width: 100%; max-height: 144px; }
.plan-sheet { fill: var(--surface-well); stroke: var(--text-tertiary); stroke-width: 1; }
.plan-centre { stroke: var(--text-tertiary); stroke-width: .8; stroke-dasharray: 2 2; fill: none; }
.plan-board { fill: var(--pcb-fill, rgba(62, 125, 98, .25)); stroke: var(--pcb-ink, #3e7d62); stroke-width: 1; }
.plan-face.pending .plan-board { opacity: .55; stroke-dasharray: 3 2; }
.plan-face.bottom .plan-board { fill: color-mix(in srgb, var(--interaction-ink) 18%, var(--surface-well)); stroke: var(--interaction-ink); }
.plan-face.active .plan-board { stroke-width: 1.6; }
.plan-face-label { fill: var(--text-default); font-size: 9px; font-weight: 650; paint-order: stroke; stroke: var(--surface-raised); stroke-width: 2px; stroke-linejoin: round; }
.plan-marker { fill: var(--text-brand); }
.placement-note { margin: 0; color: var(--text-secondary); font-size: 11px; line-height: 1.5; }
.photo-button { --button-press-scale: .98; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 7px 12px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-raised); color: var(--text-default); font: inherit; font-size: var(--body-sm-font-size); cursor: pointer; transition: var(--control-transition); }
.photo-open { width: 100%; min-height: 40px; justify-content: flex-start; text-align: start; }
.photo-open svg { flex: none; }
.photo-open .photo-reference-arrow { margin-inline-start: auto; }
.photo-reference {
  display: grid; width: 100%; padding: 0; overflow: hidden;
  border: 1px solid var(--surface-line); border-radius: var(--radius-control); corner-shape: var(--corner-shape);
  background: var(--surface-raised); color: var(--text-default); font: inherit; text-align: start; cursor: pointer;
  transition: var(--control-transition);
}
.photo-reference:hover { border-color: var(--interaction-ink); }
.photo-reference:focus-visible { outline: 2px solid var(--interaction-ink); outline-offset: 2px; }
.photo-reference-image { display: block; width: 100%; height: 96px; background: var(--surface-well); }
.photo-reference-ring { fill: color-mix(in srgb, var(--reference-ink) 20%, transparent); stroke: var(--reference-ink); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
.photo-reference-ring.top { --reference-ink: var(--pcb-ink, #3e7d62); }
.photo-reference-ring.bottom { --reference-ink: var(--interaction-ink); }
.photo-reference-summary { display: flex; gap: 8px; align-items: center; justify-content: space-between; padding: 8px 10px; }
.photo-reference-copy { display: grid; gap: 2px; min-width: 0; }
.photo-reference-copy strong { font-size: var(--body-sm-font-size); font-weight: var(--font-weight-strong); }
.photo-reference-copy small { color: var(--text-secondary); font-size: 11px; line-height: 1.4; }
.photo-reference-arrow { flex: none; color: var(--text-secondary); }
.side-state { display: block; margin-top: 2px; font-size: 10px; font-weight: 500; color: var(--text-secondary); }
.side-state.ready { color: var(--text-brand); }
.gap-notice { display: grid; justify-items: start; gap: 6px; padding: 8px 10px; border-radius: var(--radius-control); background: var(--status-warning-surface-l1); }
.confirm-controls { display: flex; flex-wrap: wrap; gap: 6px; }
.confirm-face { flex: 1; border-color: var(--interaction-border); background: var(--control-selection-surface); color: var(--interaction-ink); font-weight: var(--font-weight-strong); }
.confirm-face svg { flex: none; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.photo-button:hover { border-color: var(--interaction-ink); color: var(--interaction-ink); }
.confirm-face:hover { background: color-mix(in srgb, var(--interaction-ink) 14%, var(--surface-raised)); }
</style>
