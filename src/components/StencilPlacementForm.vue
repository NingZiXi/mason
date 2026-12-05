<script setup lang="ts">
import { computed, defineAsyncComponent, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfigStore } from '../stores/config';
import type { JigPrintSide } from '../lib/component-relief';
import { activeBoardPlacement, boardOutlineForPlacement, isValidPlacement, MAX_PLACEMENT_OFFSET, placeBoardRing, sharedSlotProfile, sharedStencilSheetActive, sheetReferenceRing, stencilPlacementStatus, STENCIL_SIDES, suggestedSharedWindowGap, type BoardPlacement, type QuarterTurn } from '../lib/stencil-placement';
import MotionCollapse from './MotionCollapse.vue';
import SlidingIndicator from './SlidingIndicator.vue';

const StencilPhotoDialog = defineAsyncComponent(() => import('./StencilPhotoDialog.vue'));
const store = useConfigStore();
const { t } = useI18n();
const id = useId();
const c = computed(() => store.config);
const dialogOpen = ref(false);
const QUARTERS: QuarterTurn[] = [0, 1, 2, 3];

const placement = computed(() => activeBoardPlacement(c.value));
const shared = computed(() => sharedStencilSheetActive(c.value));
const compact = computed(() => sharedSlotProfile(c.value).compact);
const gapSuggestion = computed(() => suggestedSharedWindowGap(c.value));
const confirmedCount = computed(() => STENCIL_SIDES.filter(side => isValidPlacement(c.value.stencilPlacements[side])).length);
const entryState = computed(() => !c.value.stencilPlacementEnabled ? 'off'
  : (shared.value ? confirmedCount.value === STENCIL_SIDES.length && !store.stencilPlacementHasDrafts : !!placement.value)
    && stencilPlacementStatus(c.value) === 'ready' ? 'ready' : 'pending');
const entryLabel = { off: 'placement.entryOff', ready: 'placement.entryOn', pending: 'placement.entryPending' } as const;

// Shared-sheet edits are drafts until explicitly confirmed per face. This
// leaves the last valid tray usable while preventing a guessed centred pose.
const drafts = computed(() => store.stencilPlacementDrafts);
const centered: BoardPlacement = { x: 0, y: 0, quarter: 0 };
const activeDraft = computed(() => drafts.value[c.value.jigPrintSide]);
const displayed = computed(() => shared.value ? activeDraft.value ?? placement.value ?? centered : placement.value ?? centered);
const updateNeeded = computed(() => shared.value && (!!activeDraft.value || !placement.value));
function toggle() {
  if (c.value.stencilPlacementEnabled && shared.value) {
    for (const side of STENCIL_SIDES) store.setStencilPlacementDraft(side, null);
  }
  c.value.stencilPlacementEnabled = !c.value.stencilPlacementEnabled;
}
function toggleShared() {
  store.setSharedStencilSheet(!shared.value);
}
function applySuggestedGap() {
  const value = gapSuggestion.value;
  if (value !== null) c.value.windowGap = value;
}
function chooseSide(side: JigPrintSide) {
  c.value.jigPrintSide = side;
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
  if (!shared.value || !isValidPlacement(displayed.value)) return;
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
  <section v-if="c.appMode === 'jig'" class="parameter-section placement-section" :aria-label="t('placement.title')">
    <div class="placement-heading">
      <span class="section-label">{{ t('placement.title') }}</span>
      <span class="entry-state" :class="`state-${entryState}`" aria-live="polite">{{ t(entryLabel[entryState]) }}</span>
    </div>
    <button type="button" class="placement-entry" role="switch" :aria-checked="c.stencilPlacementEnabled"
      :aria-describedby="`${id}-hint`" :aria-controls="`${id}-settings`" @click="toggle">
      <span class="entry-copy">
        <span class="entry-title">{{ t('placement.enabled') }}</span>
        <span :id="`${id}-hint`" class="entry-hint">{{ t('placement.entryHint') }}</span>
      </span>
      <span class="entry-switch" aria-hidden="true"><span class="entry-thumb" /></span>
    </button>
    <MotionCollapse :id="`${id}-settings`" :open="c.stencilPlacementEnabled">
      <div class="placement-settings">
        <button type="button" class="shared-entry" role="switch" :aria-checked="shared" @click="toggleShared">
          <span>{{ t('placement.sharedSheet') }}</span>
          <span class="entry-switch" aria-hidden="true"><span class="entry-thumb" /></span>
        </button>
        <p v-if="shared" class="placement-note">{{ t('placement.sharedHint') }}</p>
        <p v-if="compact" class="placement-note" role="status">{{ t('placement.compactFrame') }}</p>
        <div v-if="gapSuggestion !== null" class="gap-notice" role="status">
          <p class="placement-note">{{ t('placement.gapSuggestion') }}</p>
          <button class="photo-button" type="button" @click="applySuggestedGap">{{ t('placement.applyGap', { gap: gapSuggestion.toFixed(2) }) }}</button>
        </div>
        <span :id="`${id}-side`" class="field-label">{{ t('placement.printSide') }}</span>
        <div class="side-picker" role="group" :aria-labelledby="`${id}-side`">
          <SlidingIndicator />
          <button v-for="side in (['top', 'bottom'] as const)" :key="side" type="button" class="side-button"
            :class="{ active: c.jigPrintSide === side }" :aria-pressed="c.jigPrintSide === side" @click="chooseSide(side)">
            <span>{{ t(`relief.${side}`) }}</span>
            <small v-if="shared" class="side-state" :class="{ ready: c.stencilPlacements[side] && !drafts[side] }">
              {{ t(c.stencilPlacements[side] && !drafts[side] ? 'placement.faceConfirmed' : 'placement.facePending') }}
            </small>
          </button>
        </div>

        <svg class="placement-plan" viewBox="-130 -72 260 144" role="img" :aria-label="t('placement.planLabel')">
          <rect v-bind="plan.sheet" class="plan-sheet" rx="2" />
          <path d="M-8 0H8M0-8V8" class="plan-centre" />
          <g v-for="board in plan.boards" :key="board.side" class="plan-face" :class="[board.side, { active: board.active, pending: board.pending }]">
            <path :d="board.path" class="plan-board" />
            <text v-if="shared" :x="board.x" :y="board.y" class="plan-face-label" text-anchor="middle" dominant-baseline="central">{{ t(`relief.${board.side}`) }}</text>
            <circle v-else-if="placement" :cx="board.x" :cy="board.y" r="2.2" class="plan-marker" />
          </g>
        </svg>

        <div class="field-row">
          <div class="field">
            <label :for="`${id}-x`" class="field-label">{{ t('placement.offsetX') }}</label>
            <el-input-number :id="`${id}-x`" :model-value="displayed.x" :value-on-clear="displayed.x"
              :min="-MAX_PLACEMENT_OFFSET" :max="MAX_PLACEMENT_OFFSET" :step="0.1" :precision="2" size="default" style="width: 100%"
              @update:model-value="updateOffset('x', $event)" />
          </div>
          <div class="field">
            <label :for="`${id}-y`" class="field-label">{{ t('placement.offsetY') }}</label>
            <el-input-number :id="`${id}-y`" :model-value="displayed.y" :value-on-clear="displayed.y"
              :min="-MAX_PLACEMENT_OFFSET" :max="MAX_PLACEMENT_OFFSET" :step="0.1" :precision="2" size="default" style="width: 100%"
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

        <button v-if="shared" type="button" class="shared-entry face-flip" role="switch" :aria-checked="displayed.stencilFlipped === true"
          @click="edit({ stencilFlipped: !displayed.stencilFlipped })">
          <span>{{ t('placement.flipReferenceFace') }}</span>
          <span class="entry-switch" aria-hidden="true"><span class="entry-thumb" /></span>
        </button>
        <p v-if="displayed.stencilFlipped" class="placement-note">{{ t('placement.flipNote') }}</p>
        <p v-else-if="!placement" class="placement-note">{{ t('placement.pendingNote') }}</p>
        <div v-if="updateNeeded" class="confirm-controls">
          <button type="button" class="photo-button confirm-face" @click="confirmSide">{{ t('placement.confirmCurrentFace') }}</button>
          <button v-if="activeDraft" type="button" class="photo-button" @click="store.setStencilPlacementDraft(c.jigPrintSide, null)">{{ t('placement.cancel') }}</button>
        </div>

        <button type="button" class="photo-button" @click="dialogOpen = true">
          <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
            <path d="M3 6.5h3l1.5-2h5L14 6.5h3v9H3z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
            <circle cx="10" cy="11" r="2.8" fill="none" stroke="currentColor" stroke-width="1.3" />
          </svg>
          {{ t('placement.fromPhoto') }}
        </button>
      </div>
    </MotionCollapse>
    <StencilPhotoDialog v-if="dialogOpen" v-model="dialogOpen" :shared-sheet="shared" />
  </section>
</template>

<style scoped>
.placement-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.placement-heading .section-label { flex: 1; }
.entry-state { flex-shrink: 0; padding: 2px 8px; border-radius: var(--radius-full); background: var(--surface-well); color: var(--text-secondary); font-size: 11px; }
.entry-state.state-ready { color: var(--text-brand); }
.entry-state.state-pending { color: var(--text-warning, #b7791f); }
.placement-entry { display: flex; align-items: center; gap: 12px; width: 100%; padding: 10px 12px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); corner-shape: var(--corner-shape); background: var(--surface-raised); color: inherit; font: inherit; text-align: left; cursor: pointer; }
.placement-entry:focus-visible { outline: 2px solid var(--interaction-ink); outline-offset: 2px; }
.entry-copy { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.entry-title { font-size: var(--body-sm-font-size); font-weight: 600; }
.entry-hint { color: var(--text-secondary); font-size: 11px; line-height: 1.45; }
.entry-switch { position: relative; flex-shrink: 0; width: 30px; height: 18px; border-radius: 9px; background: var(--surface-line); transition: background var(--motion-fast) var(--ease-out); }
.entry-thumb { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--surface-raised); box-shadow: 0 1px 2px rgba(0, 0, 0, .2); transition: transform var(--motion-fast) var(--ease-out); }
.placement-entry[aria-checked='true'] .entry-switch, .shared-entry[aria-checked='true'] .entry-switch { background: var(--text-brand); }
.placement-entry[aria-checked='true'] .entry-thumb, .shared-entry[aria-checked='true'] .entry-thumb { transform: translateX(12px); }
.placement-settings { display: flex; flex-direction: column; gap: 8px; padding-top: 12px; }
.placement-settings > .field-label { margin-bottom: 0; }
.side-picker, .rotation-picker { position: relative; display: grid; grid-template-columns: repeat(2, 1fr); gap: 2px; padding: 2px; border-radius: var(--radius-control); background: var(--surface-well); }
.rotation-picker { grid-template-columns: repeat(4, 1fr); }
.side-button { position: relative; z-index: 1; padding: 5px 6px; border: 0; border-radius: calc(var(--radius-control) - 2px); background: transparent; color: var(--text-secondary); font: inherit; font-size: var(--body-sm-font-size); cursor: pointer; }
.side-button.active { color: var(--text-default); font-weight: 600; }
.placement-plan { display: block; width: 100%; max-height: 144px; }
.plan-sheet { fill: var(--surface-well); stroke: var(--text-tertiary); stroke-width: 1; }
.plan-centre { stroke: var(--text-tertiary); stroke-width: .8; stroke-dasharray: 2 2; fill: none; }
.plan-board { fill: var(--pcb-fill, rgba(62, 125, 98, .25)); stroke: var(--pcb-ink, #3e7d62); stroke-width: 1; }
.plan-face.pending .plan-board { opacity: .55; stroke-dasharray: 3 2; }
.plan-face.bottom .plan-board { fill: var(--grip-fill); stroke: var(--grip-ink); }
.plan-face.active .plan-board { stroke-width: 1.6; }
.plan-face-label { fill: var(--text-default); font-size: 9px; font-weight: 650; paint-order: stroke; stroke: var(--surface-raised); stroke-width: 2px; stroke-linejoin: round; }
.plan-marker { fill: var(--text-brand); }
.placement-note { margin: 0; color: var(--text-secondary); font-size: 11px; line-height: 1.5; }
.photo-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 12px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-raised); color: var(--text-default); font: inherit; font-size: var(--body-sm-font-size); cursor: pointer; }
.shared-entry { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 9px; width: 100%; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-raised); color: var(--text-default); text-align: left; font: inherit; font-size: var(--body-sm-font-size); cursor: pointer; }
.face-flip { background: transparent; color: var(--text-secondary); }
.side-state { display: block; margin-top: 2px; font-size: 10px; font-weight: 500; color: var(--text-secondary); }
.side-state.ready { color: var(--text-brand); }
.gap-notice { display: grid; justify-items: start; gap: 6px; padding: 8px 10px; border-radius: var(--radius-control); background: var(--status-warning-surface-l1); }
.confirm-controls { display: flex; flex-wrap: wrap; gap: 6px; }
.confirm-face { flex: 1; border-color: var(--interaction-ink); color: var(--interaction-ink); }
.photo-button:hover { border-color: var(--interaction-ink); color: var(--interaction-ink); }
</style>
