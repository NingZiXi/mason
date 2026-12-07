<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfigStore } from '../stores/config';
import InlineHelp from './InlineHelp.vue';
import JigFixtureSidePicker from './JigFixtureSidePicker.vue';
import SlidingIndicator from './SlidingIndicator.vue';
import { exportsBothJigSides } from '../lib/jig-printing';
import { sharedStencilSheetActive } from '../lib/stencil-placement';

const store = useConfigStore();
const { t } = useI18n();
const c = computed(() => store.config);
const sharedSheet = computed(() => sharedStencilSheetActive(c.value));
const both = computed(() => exportsBothJigSides(c.value));
const scope = computed(() => both.value ? 'both' : c.value.jigPrintSide);
const scopes = ['top', 'bottom', 'both'] as const;
function selectScope(value: 'top' | 'bottom' | 'both') {
  if (value === scope.value) return;
  if (value === 'both') store.setJigPrinting(c.value.jigPrintSide, 'separate');
  else store.setJigPrinting(value, 'single');
}
</script>

<template>
  <section v-if="c.appMode === 'jig' && !sharedSheet" class="jig-printing" :aria-label="t('jigPrinting.title')">
    <InlineHelp id="jig-printing-face-help" topic="jigPrintFace" :label="t('jigPrinting.title')">
      <span class="jig-printing-title">{{ t('jigPrinting.title') }}</span>
      <template #control>
        <div class="print-options" role="group" :aria-label="t('jigPrinting.title')">
          <SlidingIndicator />
          <button v-for="item in scopes" :key="item" type="button"
            :class="{ active: scope === item }" :aria-pressed="scope === item" @click="selectScope(item)">{{ t(`jigPrinting.${item}`) }}</button>
        </div>
      </template>
    </InlineHelp>
    <template v-if="both">
      <InlineHelp id="jig-printing-layout-help" class="jig-layout-help" topic="jigFixtureLayout" :label="t('jigPrinting.configuration')">
        <span class="print-caption">{{ t('jigPrinting.configuration') }}</span>
        <template #control>
          <div class="tray-options" role="group" :aria-label="t('jigPrinting.configuration')">
            <button v-for="mode in (['separate', 'reversible'] as const)" :key="mode" type="button"
              :class="{ active: c.jigTrayMode === mode }" :aria-pressed="c.jigTrayMode === mode"
              @click="store.setJigPrinting(c.jigPrintSide, mode)">{{ t(`jigPrinting.${mode}`) }}</button>
          </div>
        </template>
      </InlineHelp>
      <InlineHelp id="jig-printing-settings-help" class="jig-settings-help" :label="t('jigPrinting.settingsSide')"
        :topic="c.jigTrayMode === 'separate' ? 'jigSeparateSettings' : 'jigSharedSettings'">
        <span class="print-caption">{{ t('jigPrinting.settingsSide') }}</span>
        <template #trailing><JigFixtureSidePicker context="settings" hide-caption /></template>
      </InlineHelp>
    </template>
  </section>
</template>

<style scoped>
.jig-printing { display: grid; gap: 8px; padding: 14px 0; border-top: 1px solid var(--surface-line); }
.jig-printing-title { color: var(--text-default); font-size: var(--body-md-font-size); font-weight: var(--font-weight-strong); }
.print-caption { color: var(--text-secondary); font-size: var(--body-sm-font-size); font-weight: var(--font-weight-strong); }
.jig-layout-help, .jig-settings-help { margin-top: 3px; }
.jig-settings-help :deep(.help-heading) { flex-wrap: wrap; }
.jig-settings-help :deep(.help-trailing) { max-width: 100%; padding-inline-start: 0; }
.jig-settings-help :deep(.fixture-side-picker.settings) { margin-top: 0; }
.print-options, .tray-options { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 5px; }
.print-options { margin-top: 5px; position: relative; isolation: isolate; padding: 3px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-well); }
.print-options button, .tray-options button { --button-press-scale: .98; min-height: 32px; padding: 5px 7px; font: inherit; font-size: var(--body-sm-font-size); border-radius: var(--radius-control); cursor: pointer; color: var(--text-secondary); transition: var(--control-transition); }
.print-options button { position: relative; border: 0; background: transparent; }
.print-options button.active, .tray-options button.active { color: var(--interaction-ink); }
.tray-options { margin-top: 5px; }
.tray-options button { min-height: 39px; padding: 6px 8px; border: 1px solid var(--surface-line); background: var(--surface-raised); font-weight: var(--font-weight-strong); overflow-wrap: anywhere; }
.tray-options button:hover, .tray-options button.active { border-color: var(--interaction-border); }
.tray-options button.active { background: var(--control-selection-surface); }
</style>
