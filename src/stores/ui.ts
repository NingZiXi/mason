/**
 * UI 全局状态:主题、语言、启动更新检查与默认导出格式
 * 持久化到 localStorage,主题写入 html class(Element Plus dark 也用同一 class)
 */
import { acceptHMRUpdate, defineStore } from "pinia";
import { computed, onScopeDispose, ref, watch } from "vue";
import { i18n } from "../i18n";
import { getSystemLocale, SUPPORTED_LOCALES, type LocalePreference } from "../lib/locales";

export type Theme = "light" | "dark" | "system";
export type Skin = "classic" | "sakura";
export type ExportFormat = "stl" | "step";
export type StencilFabricationMode = "3d" | "laser";

const THEME_KEY = "psj_theme";
const SKIN_KEY = "psj_skin";
const SAKURA_UNLOCKED_KEY = "psj_sakura_unlocked";
const LOCALE_KEY = "psj_locale";
const STARTUP_UPDATES_KEY = "psj_check_updates_on_startup";
const EXPORT_FORMAT_KEY = "psj_default_export_format";
const STENCIL_FABRICATION_MODE_KEY = "psj_stencil_fabrication_mode";
const ONBOARDING_KEY = "psj_onboarding_seen_v1";
const INSPECTION_ONBOARDING_KEY = "psj_inspection_onboarding_seen_v1";

function readStored<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  try {
    const v = localStorage.getItem(key);
    if (v !== null && allowed.includes(v as T)) return v as T;
  } catch { /* ignore */ }
  return fallback;
}

function readBoolean(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    if (value === "true") return true;
    if (value === "false") return false;
  } catch { /* ignore */ }
  return fallback;
}

export const useUiStore = defineStore("ui", () => {
  const theme = ref<Theme>(readStored<Theme>(THEME_KEY, "light", ["light", "dark", "system"]));
  const sakuraUnlocked = ref(readBoolean(SAKURA_UNLOCKED_KEY, false));
  const savedSkin = readStored<Skin>(SKIN_KEY, "classic", ["classic", "sakura"]);
  const skin = ref<Skin>(savedSkin === "sakura" && !sakuraUnlocked.value ? "classic" : savedSkin);
  const skinCelebrationActive = ref(false);
  /** The scene has started moving; earlier its snapshot is still being taken. */
  const skinCelebrationPlaying = ref(false);
  const skinCelebrationWasUnlocked = ref(false);
  const skinBeforeCelebration = ref<Skin>(skin.value);
  const skinCelebrationTarget = computed<Skin>(() => skinBeforeCelebration.value === "classic" ? "sakura" : "classic");
  const locale = ref<LocalePreference>(readStored<LocalePreference>(LOCALE_KEY, "system", ['system', ...SUPPORTED_LOCALES]));
  const systemLocale = ref(getSystemLocale());
  const resolvedLocale = computed(() => locale.value === 'system' ? systemLocale.value : locale.value);
  const onLanguageChange = () => { systemLocale.value = getSystemLocale(); };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('languagechange', onLanguageChange);
    onScopeDispose(() => window.removeEventListener('languagechange', onLanguageChange));
  }
  const checkUpdatesOnStartup = ref(readBoolean(STARTUP_UPDATES_KEY, true));
  const defaultExportFormat = ref<ExportFormat>(readStored<ExportFormat>(EXPORT_FORMAT_KEY, "stl", ["stl", "step"]));
  const stencilFabricationMode = ref<StencilFabricationMode>(readStored<StencilFabricationMode>(STENCIL_FABRICATION_MODE_KEY, "3d", ["3d", "laser"]));
  const onboardingSeen = ref(readBoolean(ONBOARDING_KEY, false));
  const inspectionOnboardingSeen = ref(readBoolean(INSPECTION_ONBOARDING_KEY, false));

  // Every launch nudges towards the hidden skin after the tour, until it is found.
  const skinHintAvailable = computed(() => onboardingSeen.value && !sakuraUnlocked.value);

  function dismissOnboarding() {
    onboardingSeen.value = true;
    try { localStorage.setItem(ONBOARDING_KEY, "true"); } catch { /* keep usable without storage */ }
  }

  function dismissInspectionOnboarding() {
    inspectionOnboardingSeen.value = true;
    try { localStorage.setItem(INSPECTION_ONBOARDING_KEY, "true"); } catch { /* keep usable without storage */ }
  }

  const systemTheme = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const systemDark = ref(systemTheme?.matches ?? false);
  // Persist the chosen mode; renderers consume the currently resolved color.
  const resolvedTheme = computed<"light" | "dark">(() => theme.value === "system"
    ? (systemDark.value ? "dark" : "light") : theme.value);
  const onSystemThemeChange = (event: MediaQueryListEvent) => { systemDark.value = event.matches; };
  if (systemTheme) {
    if (typeof systemTheme.addEventListener === "function") {
      systemTheme.addEventListener("change", onSystemThemeChange);
      onScopeDispose(() => systemTheme.removeEventListener("change", onSystemThemeChange));
    } else {
      systemTheme.addListener(onSystemThemeChange);
      onScopeDispose(() => systemTheme.removeListener(onSystemThemeChange));
    }
  }

  function applyTheme() {
    document.documentElement.classList.toggle("dark", resolvedTheme.value === "dark");
  }

  function setTheme(t: Theme) {
    theme.value = t;
  }

  function applySkin() {
    document.documentElement.setAttribute?.("data-skin", skin.value);
  }

  function setSkin(value: Skin) {
    if (value !== "classic" && value !== "sakura") return;
    if (value === "sakura" && !sakuraUnlocked.value) return;
    skin.value = value;
  }

  function beginSkinCelebration(): boolean {
    if (skinCelebrationActive.value) return false;
    skinBeforeCelebration.value = skin.value;
    skinCelebrationWasUnlocked.value = sakuraUnlocked.value;
    skinCelebrationActive.value = true;
    return true;
  }

  function previewCelebrationSkin() {
    if (!skinCelebrationActive.value) return;
    sakuraUnlocked.value = true;
    // A repeated preview, skip or result callback always applies the same
    // destination rather than toggling whichever skin is currently visible.
    setSkin(skinCelebrationTarget.value);
  }

  function endSkinCelebration(keep: boolean) {
    if (!skinCelebrationActive.value) return;
    if (keep) previewCelebrationSkin();
    else setSkin(skinBeforeCelebration.value);
    skinCelebrationActive.value = false;
    skinCelebrationPlaying.value = false;
  }

  function setLocale(l: LocalePreference) {
    if (l === 'system') onLanguageChange();
    locale.value = l;
  }

  // 初始化时应用一次
  applyTheme();
  applySkin();
  // Clear the former in-app override; desktop motion stays enabled independently of the OS.
  document.documentElement.classList.toggle("reduce-motion", false);
  watch(resolvedLocale, (value) => {
    i18n.global.locale.value = value;
    document.documentElement.lang = value === 'zh' ? 'zh-Hans' : value;
  }, { immediate: true });

  watch(resolvedTheme, applyTheme);
  // Unlock and selection must survive an immediate app close, including during the reveal.
  watch(sakuraUnlocked, (unlocked) => {
    try { localStorage.setItem(SAKURA_UNLOCKED_KEY, String(unlocked)); } catch { /* keep usable without storage */ }
  }, { flush: "sync" });
  watch(skin, (value) => {
    applySkin();
    try { localStorage.setItem(SKIN_KEY, value); } catch { /* keep usable without storage */ }
  }, { flush: "sync" });
  watch(theme, (t) => {
    try { localStorage.setItem(THEME_KEY, t); } catch { /* ignore */ }
  });

  watch(locale, (l) => {
    try { localStorage.setItem(LOCALE_KEY, l); } catch { /* ignore */ }
  });

  watch(checkUpdatesOnStartup, (enabled) => {
    try { localStorage.setItem(STARTUP_UPDATES_KEY, String(enabled)); } catch { /* ignore */ }
  });
  watch(defaultExportFormat, (format) => {
    try { localStorage.setItem(EXPORT_FORMAT_KEY, format); } catch { /* ignore */ }
  });
  watch(stencilFabricationMode, (mode) => {
    try { localStorage.setItem(STENCIL_FABRICATION_MODE_KEY, mode); } catch { /* ignore */ }
  });

  return { theme, resolvedTheme, skin, sakuraUnlocked, skinCelebrationActive, skinCelebrationPlaying,
    skinCelebrationWasUnlocked, skinBeforeCelebration, skinCelebrationTarget, setSkin, beginSkinCelebration,
    previewCelebrationSkin, endSkinCelebration, locale, resolvedLocale, checkUpdatesOnStartup, defaultExportFormat, stencilFabricationMode,
    skinHintAvailable, onboardingSeen, dismissOnboarding, inspectionOnboardingSeen, dismissInspectionOnboarding, setTheme, setLocale };
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useUiStore, import.meta.hot));
}
