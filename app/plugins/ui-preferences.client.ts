import { usePreferenceStore } from '@/stores/user';
import { normalizeMotionFeel } from '@/lib/motion/spring';
import { v2GetUiPreferences, v2PatchUiPreferences } from '@/api/v2/ui-preferences';
import { authQueueFor } from '@/services/auth-request-queue';
import {
  normalizeAppLocale,
  useAppLocaleController
} from '@/composables/useAppLocale';

/**
 * 客户端 UI 偏好同步插件
 *
 * 作用：
 * - 读取 Pinia 中的用户外观偏好（主题、字号、紧凑模式、语言）
 * - 将其同步到 <html> 上的 class 或 data-* 属性，配合全局 CSS 生效
 * - 监听偏好变化，实时更新，不需要刷新页面
 *
 * 注意：仅在客户端运行（process.server 时直接返回）
 */

export default defineNuxtPlugin((nuxtApp) => {
  if (process.server) return;
  const pref = usePreferenceStore();
  const colorMode = useColorMode();
  const { locale } = useAppLocaleController();
  const auth = authQueueFor(nuxtApp);

  if (
    pref.preferences.theme_mode === 'system' &&
    (colorMode.preference === 'light' || colorMode.preference === 'dark')
  ) {
    pref.updatePreference('theme_mode', colorMode.preference);
  }

  // html 根节点，用于挂载 class 与 data- 属性
  const html = document.documentElement;
  // 用于系统主题监听的匹配器（仅当选择“跟随系统”时开启监听）
  let mql: MediaQueryList | null = null;

  /**
   * 根据偏好应用主题（dark/light/system）
   * - dark: 强制添加 .dark
   * - light: 强制添加 .light 并移除 .dark
   * - system: 依据操作系统偏好，并监听系统切换及时更新
   */
  const applyTheme = () => {
    const mode = pref.preferences.theme_mode;
    const setResolvedDark = (isDark: boolean) => {
      html.classList.toggle('dark', isDark);
      html.classList.toggle('light', !isDark);
      colorMode.value = isDark ? 'dark' : 'light';
    };

    // cleanup previous listener
    // 清除上一次添加的系统主题监听器，避免重复绑定
    if (mql) {
      try {
        mql.removeEventListener('change', onSystemChange);
      } catch {}
      mql = null;
    }

    function onSystemChange(e: MediaQueryListEvent) {
      setResolvedDark(e.matches);
    }

    if (mode === 'dark') setResolvedDark(true);
    else if (mode === 'light') setResolvedDark(false);
    else {
      mql = window.matchMedia(
        '(prefers-color-scheme: dark)'
      );
      setResolvedDark(mql.matches);
      try {
        mql.addEventListener('change', onSystemChange);
      } catch {}
    }
    if (colorMode.preference !== mode) {
      colorMode.preference = mode;
    }
    // 额外记录 theme 到 data- 属性，便于需要时做基于数据属性的选择器
    html.dataset.theme = String(mode);
  };

  /**
   * 液态玻璃强度：在 <html> 上写入 data-glass-intensity（standard/subtle）
   */
  const applyGlassIntensity = () => {
    html.dataset.glassIntensity =
      pref.preferences.glass_intensity === 'subtle' ? 'subtle' : 'standard';
  };

  /**
   * 全局交互手感曲线：在 <html> 上写入 data-motion-feel（crisp/silky/springy）
   */
  const applyMotionFeel = () => {
    html.dataset.motionFeel = normalizeMotionFeel(pref.preferences.motion_feel);
  };

  /**
   * 将字号偏好写入 data-font-size（small/normal/large）
   * 对应全局 CSS 中基于 data 属性的 font-size 映射
   */
  const applyFontSize = () => {
    html.dataset.fontSize = String(
      pref.preferences.font_size || 'normal'
    );
  };

  /**
   * 紧凑模式：在 <html> 上添加/移除 .compact 类
   * 全局 CSS 会在 .compact 作用域下收紧常见间距/内边距
   */
  const applyCompact = () => {
    if (pref.preferences.compact_mode)
      html.classList.add('compact');
    else html.classList.remove('compact');
  };

  const applyLanguage = () => {
    const lang = normalizeAppLocale(locale.value);
    if (
      normalizeAppLocale(pref.preferences.language) !== lang
    ) {
      pref.updatePreference('language', lang);
    }
    html.setAttribute('lang', lang);
  };

  // initial apply
  applyTheme();
  applyGlassIntensity();
  applyMotionFeel();
  applyFontSize();
  applyCompact();
  applyLanguage();

  // Cross-device UI & motion-feel sync (instant local UX + background server sync)
  let syncingFromServer = false;
  let hydratedUserId = 0;
  let lastSyncedSnapshot = '';
  let fetchAbort: AbortController | null = null;
  let patchTimer: ReturnType<typeof setTimeout> | null = null;

  const currentSyncPayload = () => ({
    theme_mode: pref.preferences.theme_mode,
    font_size: pref.preferences.font_size,
    compact_mode: Boolean(pref.preferences.compact_mode),
    motion_feel: normalizeMotionFeel(pref.preferences.motion_feel),
    glass_intensity: pref.preferences.glass_intensity === 'subtle' ? 'subtle' as const : 'standard' as const
  });

  const scheduleRemotePatch = () => {
    if (syncingFromServer || !pref.isLoggedIn || auth.isIdentityChanging) return;
    if (hydratedUserId !== pref.preferences.user.id) return;
    const payload = currentSyncPayload();
    const key = JSON.stringify(payload);
    if (key === lastSyncedSnapshot) return;
    if (patchTimer) clearTimeout(patchTimer);
    const revision = auth.revision;
    patchTimer = setTimeout(() => {
      patchTimer = null;
      if (!pref.isLoggedIn || auth.isIdentityChanging || auth.revision !== revision) return;
      lastSyncedSnapshot = key;
      void v2PatchUiPreferences(payload).catch(() => {});
    }, 150);
  };

  const hydrateFromServer = async (userId: number) => {
    fetchAbort?.abort();
    if (patchTimer) {
      clearTimeout(patchTimer);
      patchTimer = null;
    }
    if (!userId || auth.isIdentityChanging) {
      hydratedUserId = 0;
      lastSyncedSnapshot = '';
      return;
    }
    const controller = new AbortController();
    fetchAbort = controller;
    const revision = auth.revision;
    try {
      const remote = await v2GetUiPreferences(controller.signal);
      if (controller.signal.aborted || auth.revision !== revision || !pref.isLoggedIn || pref.preferences.user.id !== userId) {
        return;
      }
      if (!remote || typeof remote !== 'object' || Array.isArray(remote)) {
        lastSyncedSnapshot = JSON.stringify(currentSyncPayload());
        hydratedUserId = userId;
        return;
      }
      syncingFromServer = true;
      try {
        if (
          remote.theme_mode === 'light' ||
          remote.theme_mode === 'dark' ||
          remote.theme_mode === 'system'
        ) {
          pref.updatePreference('theme_mode', remote.theme_mode);
        }
        if (
          remote.font_size === 'small' ||
          remote.font_size === 'normal' ||
          remote.font_size === 'large'
        ) {
          pref.updatePreference('font_size', remote.font_size);
        }
        if (typeof remote.compact_mode === 'boolean') {
          pref.updatePreference('compact_mode', remote.compact_mode);
        }
        if (
          remote.motion_feel === 'crisp' ||
          remote.motion_feel === 'silky' ||
          remote.motion_feel === 'springy'
        ) {
          pref.updatePreference('motion_feel', remote.motion_feel);
        }
        if (
          remote.glass_intensity === 'standard' ||
          remote.glass_intensity === 'subtle'
        ) {
          pref.updatePreference('glass_intensity', remote.glass_intensity);
        }
        lastSyncedSnapshot = JSON.stringify(currentSyncPayload());
      } finally {
        syncingFromServer = false;
      }
      hydratedUserId = userId;
    } catch {
      if (!controller.signal.aborted && auth.revision === revision && pref.isLoggedIn && pref.preferences.user.id === userId) {
        lastSyncedSnapshot = JSON.stringify(currentSyncPayload());
        hydratedUserId = userId;
      }
    }
  };

  // watch reactive store
  // 监控相关偏好变更，逐项应用并异步同步至服务端，保证零延迟生效
  watch(
    () => [
      pref.preferences.theme_mode,
      pref.preferences.glass_intensity,
      pref.preferences.motion_feel,
      pref.preferences.font_size,
      pref.preferences.compact_mode
    ],
    () => {
      applyTheme();
      applyGlassIntensity();
      applyMotionFeel();
      applyFontSize();
      applyCompact();
      applyLanguage();
      scheduleRemotePatch();
    },
    { deep: false }
  );

  watch(
    () => (pref.isLoggedIn ? pref.preferences.user.id : 0),
    (userId) => {
      void hydrateFromServer(userId);
    },
    { immediate: true }
  );

  watch(locale, () => {
    applyLanguage();
  });
});
