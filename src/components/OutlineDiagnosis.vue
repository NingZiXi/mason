<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { OutlineDiagnosis } from '../lib/gerber/outline-diagnosis';

const props = defineProps<{ diagnosis: OutlineDiagnosis }>();
const { t } = useI18n();

/** Gerber Y points up; flip it here so markers and strokes share one space. */
const frame = computed(() => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const path of props.diagnosis.strokes) for (const [x, y] of path) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (!Number.isFinite(x0)) return null;
  const size = Math.max(x1 - x0, y1 - y0, 1), pad = size * 0.09;
  return { viewBox: `${x0 - pad} ${-y1 - pad} ${x1 - x0 + pad * 2} ${y1 - y0 + pad * 2}`, radius: size * 0.022 };
});
const drawing = computed(() => props.diagnosis.strokes.map(path => `M${path.map(([x, y]) => `${x},${-y}`).join('L')}`).join(''));
const widest = computed(() => Math.max(0, ...props.diagnosis.breaks.map(end => end.gap ?? 0)));
</script>

<template>
  <div class="outline-diagnosis">
    <template v-if="frame">
      <svg :viewBox="frame.viewBox" preserveAspectRatio="xMidYMid meet" role="img" :aria-label="t('gerber.diagnosisLabel')">
        <path :d="drawing" class="stroke" />
        <circle v-for="({ at }, i) in diagnosis.breaks" :key="`b${i}`" :cx="at[0]" :cy="-at[1]" :r="frame.radius" class="mark is-break" />
        <circle v-for="([x, y], i) in diagnosis.branches" :key="`j${i}`" :cx="x" :cy="-y" :r="frame.radius" class="mark is-branch" />
      </svg>
      <p v-if="diagnosis.breaks.length"><i class="key is-break" />{{ t(widest ? 'gerber.diagnosisBreaks' : 'gerber.diagnosisBreaksOnly', { n: diagnosis.breaks.length, gap: widest.toFixed(2) }) }}</p>
      <p v-if="diagnosis.branches.length"><i class="key is-branch" />{{ t('gerber.diagnosisBranches', { n: diagnosis.branches.length }) }}</p>
    </template>
    <p v-else>{{ t('gerber.diagnosisEmpty') }}</p>
  </div>
</template>

<style scoped>
.outline-diagnosis { margin-top: 10px; color: var(--text-secondary); font-size: 12px; line-height: 1.6; }
.outline-diagnosis svg { display: block; width: 100%; height: 150px; margin-bottom: 8px; border: 1px solid var(--border-neutral-l1); border-radius: var(--radius-8); background: var(--surface-raised); }
.outline-diagnosis p { margin: 0; }
.outline-diagnosis p + p { margin-top: 4px; }
.stroke { fill: none; stroke: var(--text-secondary); stroke-width: 1.2; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.mark { fill: none; stroke-width: 1.8; vector-effect: non-scaling-stroke; }
.mark.is-break { stroke: var(--status-error-default); }
.mark.is-branch { stroke: var(--status-warning-default); }
.key { display: inline-block; width: 9px; height: 9px; margin-right: 6px; border: 1.8px solid; border-radius: 50%; }
.key.is-break { border-color: var(--status-error-default); }
.key.is-branch { border-color: var(--status-warning-default); }
</style>
