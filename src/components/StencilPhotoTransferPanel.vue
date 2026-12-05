<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

const props = defineProps<{
  phase: 'starting' | 'waiting' | 'receiving' | 'error' | 'expired';
  session: { qrSvg: string; url: string } | null;
  secondsRemaining: number;
  error?: string | null;
}>();
const emit = defineEmits<{ back: []; retry: [] }>();
const { t } = useI18n();
const heading = ref<HTMLElement | null>(null);
const linkInput = ref<HTMLInputElement | null>(null);
const copied = ref(false);
const readySession = computed(() => props.phase === 'waiting' ? props.session : null);
const qrUrl = computed(() => readySession.value
  ? `data:image/svg+xml,${encodeURIComponent(readySession.value.qrSvg)}` : '');
const time = computed(() => {
  const seconds = Number.isFinite(props.secondsRemaining) ? Math.max(0, Math.ceil(props.secondsRemaining)) : 0;
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
});
const needsRestart = computed(() => props.error === 'needs_restart');
const notice = computed(() => needsRestart.value ? 'placement.phone.needsRestart'
  : props.phase === 'expired' ? 'placement.phone.expired'
  : props.error === 'no_lan' ? 'placement.phone.noLan'
  : props.error === 'bad_photo' ? 'placement.phone.badPhoto' : 'placement.phone.failed');
watch(() => readySession.value?.url, () => { copied.value = false; });
onMounted(() => heading.value?.focus({ preventScroll: true }));

async function copyLink() {
  const url = readySession.value?.url;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    if (readySession.value?.url === url) copied.value = true;
  } catch {
    if (readySession.value?.url !== url) return;
    linkInput.value?.focus({ preventScroll: true });
    linkInput.value?.select();
  }
}
</script>

<template>
  <div class="phone-upload-panel">
    <header class="phone-upload-heading">
      <h3 ref="heading" tabindex="-1">{{ t(needsRestart ? 'placement.phone.restartTitle' : 'placement.phone.title') }}</h3>
      <p v-if="!needsRestart">{{ t('placement.phone.guide') }}</p>
    </header>

    <div v-if="readySession" class="phone-upload-waiting">
      <div class="phone-upload-qr">
        <img :src="qrUrl" :alt="t('placement.phone.qrAlt')" width="160" height="160" />
      </div>
      <div class="phone-upload-status">
        <strong role="status"><span aria-hidden="true" />{{ t('placement.phone.waiting') }}</strong>
        <p>{{ t('placement.phone.remaining', { time }) }}</p>
      </div>
      <div class="phone-upload-link">
        <input ref="linkInput" :value="readySession.url" :aria-label="t('placement.phone.urlLabel')"
          readonly spellcheck="false" @focus="linkInput?.select()" />
        <button type="button" class="phone-upload-button" @click="copyLink">
          {{ t(copied ? 'placement.phone.copied' : 'placement.phone.copy') }}
        </button>
      </div>
    </div>
    <div v-else-if="phase === 'starting' || phase === 'waiting' || phase === 'receiving'" class="phone-upload-placeholder" role="status" aria-busy="true">
      <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 3a7 7 0 1 1-5 2" /></svg>
      {{ t(phase === 'receiving' ? 'placement.phone.receiving' : 'placement.phone.opening') }}
    </div>
    <div v-else class="phone-upload-placeholder">
      <p role="status">{{ t(notice) }}</p>
      <button v-if="!needsRestart" type="button" class="phone-upload-button phone-upload-retry" @click="emit('retry')">{{ t('placement.phone.retry') }}</button>
    </div>

    <button type="button" class="phone-upload-back" @click="emit('back')">
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13 8H3m0 0 4-4M3 8l4 4" /></svg>
      {{ t('placement.phone.back') }}
    </button>
  </div>
</template>

<style scoped>
.phone-upload-panel { display: grid; gap: 16px; color: var(--text-default); }
.phone-upload-heading { display: grid; gap: 4px; }
.phone-upload-heading h3 { width: fit-content; margin: 0; font-size: 15px; line-height: 1.35; font-weight: var(--font-weight-strong); }
.phone-upload-heading h3:focus { outline: none; }
.phone-upload-heading p, .phone-upload-status p, .phone-upload-placeholder p { margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.5; }
.phone-upload-waiting { display: grid; justify-items: center; gap: 10px; }
.phone-upload-qr { display: grid; place-items: center; width: min(184px, 100%); aspect-ratio: 1; padding: 8px; box-sizing: border-box; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: #fff; }
.phone-upload-qr img { display: block; width: min(160px, 100%); height: auto; aspect-ratio: 1; }
.phone-upload-status { display: grid; gap: 2px; justify-items: center; }
.phone-upload-status strong { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: var(--font-weight-strong); }
.phone-upload-status strong span { width: 6px; height: 6px; border-radius: 50%; background: var(--text-brand); }
.phone-upload-status p { font-variant-numeric: tabular-nums; }
.phone-upload-link { display: flex; align-items: stretch; flex-wrap: wrap; gap: 6px; width: 100%; }
.phone-upload-link input { flex: 1 1 155px; min-width: 0; padding: 6px 8px; border: 1px solid var(--surface-line); border-radius: var(--radius-control); background: var(--surface-well); color: var(--text-secondary); font: inherit; font-size: 12px; }
.phone-upload-button, .phone-upload-back { min-height: 34px; border-radius: var(--radius-control); font: inherit; font-size: 12px; cursor: pointer; transition: var(--control-transition); }
.phone-upload-button { padding: 6px 10px; border: 1px solid var(--surface-line); background: var(--surface-raised); color: var(--text-default); }
.phone-upload-button:hover { border-color: var(--interaction-ink); }
.phone-upload-button:focus-visible, .phone-upload-back:focus-visible, .phone-upload-link input:focus-visible { outline: 2px solid var(--interaction-ink); outline-offset: 2px; }
.phone-upload-placeholder { display: grid; align-content: center; justify-items: center; gap: 12px; min-height: 146px; padding: 12px; border-radius: var(--radius-control); background: var(--surface-well); color: var(--text-secondary); font-size: 12px; text-align: center; }
.phone-upload-placeholder svg, .phone-upload-back svg { flex-shrink: 0; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.phone-upload-placeholder svg { animation: phone-qr-spin 1s linear infinite; }
@keyframes phone-qr-spin { to { transform: rotate(360deg); } }
.phone-upload-retry { color: var(--text-brand); }
.phone-upload-back { display: inline-flex; align-items: center; gap: 5px; justify-self: start; padding: 4px 6px; border: 1px solid transparent; background: transparent; color: var(--text-secondary); }
.phone-upload-back:hover { background: var(--surface-well); color: var(--text-default); }
@media (prefers-reduced-motion: reduce) { .phone-upload-placeholder svg { animation: none; } }
</style>
