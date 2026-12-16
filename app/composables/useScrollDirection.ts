/**
 * 页面滚动方向与浮栏自动隐藏状态机（app/composables/useScrollDirection.ts）
 * 职责：计算归一化滚动进度与可滚动距离，结合阈值、防抖迟滞区间（hysteresis）以及顶部/底部显露保护，
 * 输出供移动端底部 Dock 等导航栏使用的滚动方向与隐藏状态；通过 rAF 合批采样并遵循减少动态效果偏好。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';

/** 页面垂直滚动方向枚举 */
export type ScrollDirection = 'up' | 'down' | 'idle';

/** 归一化后的页面滚动几何指标 */
export interface ScrollMetrics {
  scrollY: number;
  maxScroll: number;
  progress: number;
}

/** 滚动方向状态机的内部快照 */
export interface ScrollDirectionState {
  lastY: number;
  direction: ScrollDirection;
  hidden: boolean;
}

/** 自动隐藏行为的阈值与迟滞配置项 */
export interface ScrollDirectionOptions {
  threshold?: number;
  hysteresis?: number;
  topRevealOffset?: number;
}

/** 纯函数：基于滚动偏移、文档总高与视口高度计算安全钳制后的滚动进度（0..1） */
export function computeScrollMetrics(
  scrollY: number,
  docHeight: number,
  viewportHeight: number
): ScrollMetrics {
  const safeY = Math.max(0, Number.isFinite(scrollY) ? scrollY : 0);
  const safeDoc = Math.max(0, Number.isFinite(docHeight) ? docHeight : 0);
  const safeView = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const maxScroll = Math.max(0, safeDoc - safeView);
  const progress = maxScroll > 0 ? Math.min(1, Math.max(0, safeY / maxScroll)) : 0;
  return {
    scrollY: Math.min(safeY, maxScroll > 0 ? maxScroll : safeY),
    maxScroll,
    progress
  };
}

/**
 * 纯函数：根据前后纵向偏移推进滚动方向与隐藏状态。
 * - 短页面或靠近顶部（`<= topRevealOffset`）强制显露；
 * - 靠近页面底部（距底 `<= 24px`）强制显露以确保页脚与分页控件可达；
 * - 位移小于 `hysteresis` 时保持原态，防止触控板微小回弹导致导航栏高频闪烁。
 */
export function updateScrollDirection(
  prev: ScrollDirectionState,
  nextY: number,
  maxScroll: number,
  options: ScrollDirectionOptions = {}
): ScrollDirectionState {
  const threshold = options.threshold ?? 48;
  const hysteresis = options.hysteresis ?? 16;
  const topRevealOffset = options.topRevealOffset ?? 24;
  const y = Math.max(0, Number.isFinite(nextY) ? nextY : 0);

  if (maxScroll <= threshold || y <= topRevealOffset) {
    return {
      lastY: y,
      direction: y === prev.lastY ? prev.direction : 'up',
      hidden: false
    };
  }

  // Reveal dock near bottom so footer/pagination stays reachable
  if (maxScroll > 0 && y >= maxScroll - 24) {
    return {
      lastY: y,
      direction: 'down',
      hidden: false
    };
  }

  const delta = y - prev.lastY;
  if (Math.abs(delta) < hysteresis) {
    return prev;
  }

  if (delta > 0) {
    return {
      lastY: y,
      direction: 'down',
      hidden: y > threshold
    };
  }

  return {
    lastY: y,
    direction: 'up',
    hidden: false
  };
}

/** 监听全局窗口滚动与尺寸变化，提供经 rAF 节流的滚动进度、方向与隐藏状态 */
export function useScrollDirection(options: ScrollDirectionOptions = {}) {
  const scrollY = ref(0);
  const maxScroll = ref(0);
  const progress = ref(0);
  const direction = ref<ScrollDirection>('idle');
  const isHidden = ref(false);
  const prefersReducedMotion = ref(false);

  let rafId: number | null = null;
  let state: ScrollDirectionState = { lastY: 0, direction: 'idle', hidden: false };
  let mediaQuery: MediaQueryList | null = null;
  let onMotionChange: ((event: MediaQueryListEvent) => void) | null = null;

  /** 在动画帧内读取文档滚动位置并推进状态机；开启减少动效偏好时禁用自动隐藏 */
  function sample(): void {
    rafId = null;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const doc = document.documentElement;
    const y = window.scrollY || doc.scrollTop || 0;
    const metrics = computeScrollMetrics(y, doc.scrollHeight, window.innerHeight);
    scrollY.value = metrics.scrollY;
    maxScroll.value = metrics.maxScroll;
    progress.value = metrics.progress;

    if (prefersReducedMotion.value) {
      isHidden.value = false;
      state = { lastY: metrics.scrollY, direction: 'idle', hidden: false };
      return;
    }

    state = updateScrollDirection(state, metrics.scrollY, metrics.maxScroll, options);
    direction.value = state.direction;
    isHidden.value = state.hidden;
  }

  /** 合并同一渲染帧内的多次 scroll/resize 回调为单次 rAF 采样 */
  function onScroll(): void {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(sample);
  }

  /** 重置隐藏态与方向状态并立即重新采样当前视口位置 */
  function reset(): void {
    isHidden.value = false;
    state = { lastY: 0, direction: 'idle', hidden: false };
    sample();
  }

  onMounted(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia) {
      mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      prefersReducedMotion.value = mediaQuery.matches;
      onMotionChange = event => {
        prefersReducedMotion.value = event.matches;
        if (event.matches) isHidden.value = false;
      };
      mediaQuery.addEventListener?.('change', onMotionChange);
    }
    sample();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
  });

  onBeforeUnmount(() => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    }
    if (mediaQuery && onMotionChange) {
      mediaQuery.removeEventListener?.('change', onMotionChange);
    }
  });

  return {
    scrollY,
    maxScroll,
    progress,
    direction,
    isHidden,
    prefersReducedMotion,
    reset
  };
}
