<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfigStore } from '../stores/config';
import { STENCIL_SIDES } from '../lib/stencil-placement';
import SlidingIndicator from './SlidingIndicator.vue';

const props = defineProps<{ context: 'settings' | 'preview'; hideCaption?: boolean }>();
const { t } = useI18n();
const store = useConfigStore();
const label = computed(() => t(props.context === 'preview' ? 'jigPrinting.previewFixture' : 'jigPrinting.settingsSide'));
</script>

<template>
  <div class="fixture-side-picker" :class="context">
    <span v-if="!hideCaption" class="fixture-side-caption">{{ label }}</span>
    <div class="fixture-side-track" role="group" :aria-label="label">
      <SlidingIndicator />
      <button v-for="side in STENCIL_SIDES" :key="side" type="button"
        :aria-pressed="store.config.jigPrintSide === side" :class="{ active: store.config.jigPrintSide === side }"
        :disabled="store.gerberImporting" @click="store.setJigPrinting(side)">{{ t(`jigPrinting.${side}`) }}</button>
    </div>
  </div>
</template>

<style scoped>
.fixture-side-picker { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 10px; min-width: 0; }
.fixture-side-picker.settings { margin-top: 4px; }
.fixture-side-caption { color: var(--text-secondary); font-size: var(--body-sm-font-size); font-weight: var(--font-weight-strong); }
.fixture-side-track { display: flex; position: relative; isolation: isolate; gap: 3px; padding: 2px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-well); }
.fixture-side-track button { --button-press-scale: .98; position: relative; min-height: 28px; border: 0; border-radius: var(--radius-control); padding: 3px 10px; font: inherit; font-size: var(--body-sm-font-size); background: transparent; color: var(--text-secondary); cursor: pointer; transition: var(--control-transition); white-space: normal; }
.fixture-side-track button.active { color: var(--interaction-ink); font-weight: var(--font-weight-strong); }
.fixture-side-track button:disabled { opacity: .6; cursor: default; }
</style>
