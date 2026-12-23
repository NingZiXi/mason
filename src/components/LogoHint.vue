<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import CrewCursor from './CrewCursor.vue';
import { logoHintLine } from '../lib/logo-hint';
import { useUiStore } from '../stores/ui';

const props = defineProps<{ logo: HTMLElement | null; clicks: number; quiet?: boolean }>();
const emit = defineEmits<{ tap: [] }>();
const { t } = useI18n();
const ui = useUiStore();
const INVITE_DELAY = 1600, INVITE_STAY = 9000, CHEER_STAY = 2600;
const visible = ref(false);
const position = ref({ left: '0px', top: '0px' });
const line = computed(() => logoHintLine(props.clicks));
let timer: ReturnType<typeof setTimeout> | null = null;
let invited = false;

function schedule(callback: () => void, delay: number) {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; callback(); }, delay);
}

function show(stay: number) {
  const rect = props.logo?.getBoundingClientRect();
  if (!rect?.width) return false;
  position.value = { left: `${rect.right - 11}px`, top: `${rect.bottom - 9}px` };
  visible.value = true;
  schedule(() => { visible.value = false; }, stay);
  return true;
}

// Wait for the tour to finish, then peek out once per launch at most.
watch(() => ui.skinHintAvailable && !props.quiet, ready => {
  if (!ready) {
    visible.value = false;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    return;
  }
  if (invited) return;
  schedule(() => {
    if (!props.clicks) invited = show(INVITE_STAY);
  }, INVITE_DELAY);
}, { immediate: true });

// Anyone who starts clicking before the skin is found gets cheered on.
watch(() => props.clicks, clicks => {
  if (clicks && !ui.sakuraUnlocked && !props.quiet) show(CHEER_STAY);
});

onBeforeUnmount(() => { if (timer !== null) clearTimeout(timer); });
</script>

<template>
  <Teleport to="body">
    <Transition name="logo-hint">
      <div v-if="visible && !ui.skinCelebrationActive" class="logo-hint" :style="position" @click="emit('tap')">
        <CrewCursor class="logo-hint-cursor" color="var(--bg-brand)" ink="#FFFFFF" outline="var(--surface-raised)" />
        <span class="logo-hint-bubble" role="status"><span :key="clicks" class="logo-hint-line">{{ t(line.key, { n: line.left }) }}</span></span>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.logo-hint { position: fixed; z-index: 40; display: flex; align-items: flex-start; gap: 4px; cursor: pointer; user-select: none; transform-origin: 6px 6px; }
.logo-hint-cursor { flex: none; width: 30px; height: 38px; filter: drop-shadow(0 2px 5px rgb(20 20 30 / 18%)); animation: logo-hint-tap 1500ms 600ms cubic-bezier(.4, 0, .3, 1) 5; }
.logo-hint-bubble { margin-top: 18px; padding: 7px 13px; border: 1px solid var(--border-neutral-l2); border-radius: 5px 15px 15px; background: var(--surface-raised); color: var(--text-default); box-shadow: 0 5px 18px rgb(20 20 30 / 11%); font-size: 12px; line-height: 20px; white-space: nowrap; }
.logo-hint-line { display: inline-block; animation: logo-hint-line 260ms cubic-bezier(.22, 1.3, .36, 1) both; }
.logo-hint-enter-active { transition: transform 460ms cubic-bezier(.2, 1.35, .35, 1), opacity 160ms; }
.logo-hint-leave-active { transition: transform 240ms cubic-bezier(.5, 0, .8, .4), opacity 240ms; pointer-events: none; }
.logo-hint-enter-from, .logo-hint-leave-to { opacity: 0; transform: translate(-14px, -16px) scale(.35); }
@keyframes logo-hint-tap { 0%, 55%, 100% { transform: none; } 18% { transform: translate(5px, 6px) rotate(5deg); } 32% { transform: translate(-3px, -4px) scale(.94); } 42% { transform: translate(1px, 1px); } }
@keyframes logo-hint-line { from { opacity: 0; transform: translateY(6px) scale(.94); } to { opacity: 1; transform: none; } }
</style>
