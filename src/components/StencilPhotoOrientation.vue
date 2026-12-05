<script setup lang="ts">
import { useId } from 'vue';
import { useI18n } from 'vue-i18n';
import InlineHelp from './InlineHelp.vue';
import SlidingIndicator from './SlidingIndicator.vue';

const props = defineProps<{ flipped: boolean; disabled?: boolean }>();
const emit = defineEmits<{ 'update:flipped': [value: boolean] }>();
const { t } = useI18n();
const id = useId();
const choices = [
  { flipped: false, label: 'placement.photoFaceUp' },
  { flipped: true, label: 'placement.photoFaceDown' },
] as const;
function choose(value: boolean) {
  if (!props.disabled && value !== props.flipped) emit('update:flipped', value);
}
</script>

<template>
  <InlineHelp :id="`${id}-orientation-help`" class="stencil-photo-orientation" topic="placementOrientation"
    :label="t('placement.orientationTitle')">
    <span :id="`${id}-orientation-label`" class="orientation-title">{{ t('placement.orientationTitle') }}</span>
    <template #trailing>
      <div class="orientation-choices" role="group" :aria-labelledby="`${id}-orientation-label`">
        <SlidingIndicator />
        <button v-for="choice in choices" :key="choice.label" type="button" class="orientation-choice"
          :aria-pressed="flipped === choice.flipped" :disabled="disabled" @click="choose(choice.flipped)">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
            <rect x="2.25" y="6.05" width="11.5" height="3.9" rx="1" />
            <path :d="choice.flipped ? 'M5 12.35h6' : 'M5 3.65h6'" class="photo-face" />
          </svg>
          <span>{{ t(choice.label) }}</span>
        </button>
      </div>
    </template>
  </InlineHelp>
</template>

<style scoped>
.stencil-photo-orientation { min-inline-size: 0; }
.stencil-photo-orientation :deep(.help-heading) { flex-wrap: wrap; gap: 2px 5px; }
.stencil-photo-orientation :deep(.help-trailing) { max-inline-size: 100%; padding-inline-start: 0; }
.stencil-photo-orientation :deep(.help-figure) { margin-block: 5px 0; }
.orientation-title { color: var(--text-secondary); font-size: var(--body-sm-font-size); font-weight: var(--font-weight-medium); }
.orientation-choices {
  --selection-background: var(--surface-raised);
  --selection-border: var(--surface-line);
  --selection-radius: var(--radius-full);
  --selection-shadow: none;
  position: relative;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: stretch;
  padding: 2px;
  border: 1px solid var(--surface-line);
  border-radius: var(--radius-full);
  background: var(--surface-well);
}
.orientation-choice {
  --button-press-scale: .97;
  position: relative;
  z-index: 1;
  min-inline-size: 0;
  min-block-size: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 2px 8px;
  border: 0;
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--body-sm-font-size);
  line-height: 1.25;
  text-align: center;
  cursor: pointer;
  transition: var(--control-transition);
}
.orientation-choice > span { overflow-wrap: anywhere; }
.orientation-choice svg { flex: none; fill: none; stroke: currentColor; stroke-width: 1.15; stroke-linecap: round; }
.photo-face { stroke-width: 1.5; }
.orientation-choice[aria-pressed='true'] { color: var(--interaction-ink); font-weight: var(--font-weight-medium); }
.orientation-choice:hover:enabled:not([aria-pressed='true']) { color: var(--text-default); }
.orientation-choice:focus-visible { outline: 2px solid var(--interaction-border); outline-offset: -2px; }
.orientation-choice:disabled { cursor: default; opacity: .64; }
</style>
