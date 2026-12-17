import { nextTick } from 'vue';

export type AppThemeMode = 'light' | 'dark' | 'system';

export type ThemeTransitionTrigger = Event | HTMLElement | null | undefined;

let themeTransitionSeq = 0;

export interface ThemeRippleAnimationSpec {
  direction: 'to-light' | 'to-dark';
  pseudoElement: '::view-transition-new(root)' | '::view-transition-old(root)';
  clipPath: [string, string];
}

/**
 * 解析目标主题模式最终是否处于深色外观。
 */
export function resolveThemeDark(
  mode: AppThemeMode,
  systemPrefersDark: boolean
): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return systemPrefersDark;
}

/**
 * 计算一键日夜切换的目标主题。
 */
export function nextToggledTheme(isCurrentlyDark: boolean): 'light' | 'dark' {
  return isCurrentlyDark ? 'light' : 'dark';
}

/**
 * 裁剪波纹起点并计算覆盖视口四个角所需的最小扩散半径。
 */
export function computeRippleGeometry(
  origin: { x: number; y: number },
  viewport: { width: number; height: number }
): { x: number; y: number; endRadius: number } {
  const width = Math.max(0, viewport.width);
  const height = Math.max(0, viewport.height);
  const clampedX = Math.min(Math.max(origin.x, 0), width);
  const clampedY = Math.min(Math.max(origin.y, 0), height);
  const maxX = Math.max(clampedX, width - clampedX);
  const maxY = Math.max(clampedY, height - clampedY);
  return {
    x: clampedX,
    y: clampedY,
    endRadius: Math.hypot(maxX, maxY),
  };
}

/**
 * 构建对称主题波纹规则：变亮由图标向外扩散，变暗由外向图标收缩。
 */
export function buildThemeRippleSpec(
  nextIsDark: boolean,
  origin: { x: number; y: number },
  viewport: { width: number; height: number }
): ThemeRippleAnimationSpec {
  const { x, y, endRadius } = computeRippleGeometry(origin, viewport);
  if (nextIsDark) {
    return {
      direction: 'to-dark',
      pseudoElement: '::view-transition-old(root)',
      clipPath: [
        `circle(${endRadius}px at ${x}px ${y}px)`,
        `circle(0px at ${x}px ${y}px)`,
      ],
    };
  }
  return {
    direction: 'to-light',
    pseudoElement: '::view-transition-new(root)',
    clipPath: [
      `circle(0px at ${x}px ${y}px)`,
      `circle(${endRadius}px at ${x}px ${y}px)`,
    ],
  };
}

function resolveTriggerOrigin(
  trigger: ThemeTransitionTrigger,
  viewport: { width: number; height: number }
): { x: number; y: number } {
  const fallback = {
    x: Math.max(0, viewport.width - 28),
    y: 28,
  };
  if (!trigger) return fallback;

  if (typeof HTMLElement !== 'undefined' && trigger instanceof HTMLElement) {
    const rect = trigger.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
    }
    return fallback;
  }

  if (typeof Event !== 'undefined' && trigger instanceof Event) {
    if (
      typeof HTMLElement !== 'undefined' &&
      trigger.currentTarget instanceof HTMLElement
    ) {
      const rect = trigger.currentTarget.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      }
    }
    if (
      'clientX' in trigger &&
      'clientY' in trigger &&
      typeof trigger.clientX === 'number' &&
      typeof trigger.clientY === 'number' &&
      (trigger.clientX > 0 || trigger.clientY > 0)
    ) {
      return {
        x: trigger.clientX,
        y: trigger.clientY,
      };
    }
  }

  return fallback;
}

export function useThemeTransition() {
  const colorMode = useColorMode();
  const preferenceStore = usePreferenceStore();

  function applyThemeImmediately(nextMode: AppThemeMode): void {
    const systemDark =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    const nextIsDark = resolveThemeDark(nextMode, systemDark);

    colorMode.preference = nextMode;
    colorMode.value = nextIsDark ? 'dark' : 'light';
    preferenceStore.updatePreference('theme_mode', nextMode);

    if (typeof document !== 'undefined') {
      const html = document.documentElement;
      html.classList.toggle('dark', nextIsDark);
      html.classList.toggle('light', !nextIsDark);
      html.dataset.theme = nextMode;
    }
  }

  function setThemeWithTransition(
    nextMode: AppThemeMode,
    trigger?: ThemeTransitionTrigger
  ): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      applyThemeImmediately(nextMode);
      return;
    }

    const html = document.documentElement;
    const currentIsDark = html.classList.contains('dark');
    const systemDark =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    const nextIsDark = resolveThemeDark(nextMode, systemDark);
    const startViewTransition =
      typeof document.startViewTransition === 'function'
        ? document.startViewTransition.bind(document)
        : null;

    if (!startViewTransition || currentIsDark === nextIsDark) {
      applyThemeImmediately(nextMode);
      return;
    }

    const viewport = {
      width: window.innerWidth,
      height: window.innerHeight,
    };
    const origin = resolveTriggerOrigin(trigger, viewport);
    const spec = buildThemeRippleSpec(nextIsDark, origin, viewport);

    const seq = ++themeTransitionSeq;
    html.dataset.themeTransition = spec.direction;

    let transition: ReturnType<Document['startViewTransition']>;
    try {
      transition = startViewTransition(async () => {
        applyThemeImmediately(nextMode);
        await nextTick();
      });
    } catch {
      if (themeTransitionSeq === seq) {
        delete html.dataset.themeTransition;
      }
      applyThemeImmediately(nextMode);
      return;
    }

    transition.ready
      .then(() => {
        if (themeTransitionSeq !== seq || typeof html.animate !== 'function') {
          return;
        }
        html.animate(
          {
            clipPath: spec.clipPath,
          },
          {
            duration: 520,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'both',
            pseudoElement: spec.pseudoElement,
          }
        );
      })
      .catch(() => {});

    transition.finished
      .finally(() => {
        if (themeTransitionSeq === seq) {
          delete html.dataset.themeTransition;
        }
      });
  }

  function toggleThemeWithTransition(trigger?: ThemeTransitionTrigger): void {
    const currentIsDark =
      typeof document !== 'undefined'
        ? document.documentElement.classList.contains('dark')
        : colorMode.value === 'dark';
    const nextMode = nextToggledTheme(currentIsDark);
    setThemeWithTransition(nextMode, trigger);
  }

  return {
    applyThemeImmediately,
    setThemeWithTransition,
    toggleThemeWithTransition,
  };
}
