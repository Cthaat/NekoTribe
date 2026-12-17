import { ref } from 'vue';

export interface TabRect {
  left: number;
  width: number;
}

export interface HoverRect extends TabRect {
  top: number;
  height: number;
}

export function interpolateTabRect(
  rects: readonly TabRect[],
  pointerX: number,
  reduced: boolean,
): { left: number; width: number; nearestIndex: number } {
  if (rects.length === 0) return { left: 0, width: 0, nearestIndex: -1 };
  const centers = rects.map(rect => rect.left + rect.width / 2);

  if (rects.length === 1 || pointerX <= centers[0]!) {
    const first = rects[0]!;
    const excess = pointerX - centers[0]!;
    const offset = reduced ? 0 : 0.22 * first.width * Math.tanh(excess / Math.max(first.width, 24));
    return { left: first.left + offset, width: first.width, nearestIndex: 0 };
  }

  const lastIndex = rects.length - 1;
  if (pointerX >= centers[lastIndex]!) {
    const last = rects[lastIndex]!;
    const excess = pointerX - centers[lastIndex]!;
    const offset = reduced ? 0 : 0.22 * last.width * Math.tanh(excess / Math.max(last.width, 24));
    return { left: last.left + offset, width: last.width, nearestIndex: lastIndex };
  }

  for (let i = 0; i < lastIndex; i++) {
    const c0 = centers[i]!;
    const c1 = centers[i + 1]!;
    if (pointerX >= c0 && pointerX <= c1) {
      const span = Math.max(c1 - c0, 1);
      const t = (pointerX - c0) / span;
      const r0 = rects[i]!;
      const r1 = rects[i + 1]!;
      return {
        left: r0.left + (r1.left - r0.left) * t,
        width: r0.width + (r1.width - r0.width) * t,
        nearestIndex: t < 0.5 ? i : i + 1,
      };
    }
  }

  return { left: rects[0]!.left, width: rects[0]!.width, nearestIndex: 0 };
}

export function predictTargetTab(
  rects: readonly TabRect[],
  pointerX: number,
  velocityPxPerMs: number,
  enabledIndices: readonly number[],
): number {
  if (rects.length === 0 || enabledIndices.length === 0) return -1;
  const predictedX = pointerX + Math.max(-120, Math.min(120, velocityPxPerMs * 65));
  let bestIndex = -1;
  let bestDist = Infinity;
  for (const idx of enabledIndices) {
    const rect = rects[idx];
    if (!rect) continue;
    const center = rect.left + rect.width / 2;
    const dist = Math.abs(center - predictedX);
    if (dist < bestDist) {
      bestDist = dist;
      bestIndex = idx;
    }
  }
  return bestIndex;
}

function isTabDisabled(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return true;
  return typeof el.matches === 'function' ? el.matches(':disabled') : false;
}

export function useTabScrub() {
  const scrubbing = ref(false);
  const scrubRect = ref<TabRect | null>(null);
  const hoverRect = ref<HoverRect | null>(null);

  interface DragState {
    id: number;
    root: HTMLElement;
    rootLeft: number;
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    moved: boolean;
    reduced: boolean;
    tabs: HTMLElement[];
    rects: TabRect[];
    enabledIndices: number[];
  }

  let drag: DragState | undefined;
  let suppressClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | undefined;

  function clearTargetMarks(tabs: readonly HTMLElement[]) {
    for (const tab of tabs) {
      delete tab.dataset.scrubTarget;
    }
  }

  function clearDrag() {
    if (drag) clearTargetMarks(drag.tabs);
    drag = undefined;
    scrubbing.value = false;
    scrubRect.value = null;
  }

  function scheduleClearSuppress() {
    if (suppressTimer !== undefined) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => {
      suppressClick = false;
      suppressTimer = undefined;
    }, 0);
  }

  function measureTabRelativeToRoot(root: HTMLElement, tab: HTMLElement): HoverRect {
    const rootRect = root.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    return {
      left: tabRect.left - rootRect.left + root.scrollLeft,
      top: tabRect.top - rootRect.top,
      width: tabRect.width,
      height: tabRect.height,
    };
  }

  function pointerdown(e: PointerEvent) {
    if (drag || !e.isPrimary || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const root = e.currentTarget as HTMLElement | null;
    if (!root || root.dataset.orientation === 'vertical') return;
    const target = e.target instanceof Element ? e.target.closest<HTMLElement>('[role="tab"]') : null;
    if (!target || isTabDisabled(target)) return;

    const tabs = Array.from(root.querySelectorAll<HTMLElement>('[role="tab"]'));
    const enabledIndices = tabs.reduce<number[]>((acc, el, idx) => {
      if (!isTabDisabled(el)) acc.push(idx);
      return acc;
    }, []);
    if (enabledIndices.length < 2) return;

    const rootRect = root.getBoundingClientRect();
    const rects: TabRect[] = tabs.map(el => {
      const r = el.getBoundingClientRect();
      return { left: r.left - rootRect.left + root.scrollLeft, width: r.width };
    });
    if (rects.every(r => r.width <= 0)) return;

    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    suppressClick = false;
    drag = {
      id: e.pointerId,
      root,
      rootLeft: rootRect.left,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastTime: e.timeStamp,
      velocity: 0,
      moved: false,
      reduced,
      tabs,
      rects,
      enabledIndices,
    };
  }

  function pointermove(e: PointerEvent) {
    if (!drag) {
      if (e.pointerType === 'touch') return;
      const root = e.currentTarget as HTMLElement | null;
      if (!root || root.dataset.orientation === 'vertical') return;
      const tab = e.target instanceof Element ? e.target.closest<HTMLElement>('[role="tab"]') : null;
      if (!tab || !root.contains(tab) || isTabDisabled(tab)) {
        hoverRect.value = null;
        return;
      }
      hoverRect.value = measureTabRelativeToRoot(root, tab);
      return;
    }

    if (drag.id !== e.pointerId) return;
    if (!drag.moved) {
      const dx = Math.abs(e.clientX - drag.startX);
      const dy = Math.abs(e.clientY - drag.startY);
      if (dy > 6 && dy > dx) {
        clearDrag();
        return;
      }
      if (dx < 5) return;
      drag.moved = true;
      scrubbing.value = true;
      hoverRect.value = null;
      try {
        drag.root.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore if element cannot capture pointer in synthetic environments.
      }
    }

    const pointerX = e.clientX - drag.rootLeft + drag.root.scrollLeft;
    const dt = Math.max(8, e.timeStamp - drag.lastTime);
    drag.velocity = (e.clientX - drag.lastX) / dt;
    drag.lastX = e.clientX;
    drag.lastTime = e.timeStamp;

    const interp = interpolateTabRect(drag.rects, pointerX, drag.reduced);
    scrubRect.value = { left: interp.left, width: interp.width };

    const nearestEnabled = predictTargetTab(drag.rects, pointerX, 0, drag.enabledIndices);
    for (let i = 0; i < drag.tabs.length; i++) {
      const tab = drag.tabs[i]!;
      if (i === nearestEnabled) tab.dataset.scrubTarget = 'true';
      else delete tab.dataset.scrubTarget;
    }
  }

  function pointerup(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    const current = drag;
    if (!current.moved) {
      clearDrag();
      return;
    }

    const velocity = e.timeStamp - current.lastTime > 90 ? 0 : current.velocity;
    const pointerX = e.clientX - current.rootLeft + current.root.scrollLeft;
    const targetIndex = predictTargetTab(current.rects, pointerX, velocity, current.enabledIndices);
    const targetTab = targetIndex >= 0 ? current.tabs[targetIndex] : undefined;

    try {
      current.root.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore already released capture.
    }
    suppressClick = true;
    scheduleClearSuppress();
    clearDrag();

    if (targetTab && targetTab.isConnected && targetTab.getAttribute('aria-selected') !== 'true') {
      if (typeof MouseEvent === 'function') {
        targetTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      }
      targetTab.click();
      targetTab.focus({ preventScroll: true });
    }
  }

  function pointercancel(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    clearDrag();
  }

  function lostpointercapture(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    clearDrag();
  }

  function pointerleave() {
    if (!drag) hoverRect.value = null;
  }

  function clickCapture(e: MouseEvent) {
    if (!suppressClick || e.detail <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    suppressClick = false;
    if (suppressTimer !== undefined) {
      clearTimeout(suppressTimer);
      suppressTimer = undefined;
    }
  }

  return {
    scrubbing,
    scrubRect,
    hoverRect,
    events: {
      pointerdown,
      pointermove,
      pointerup,
      pointercancel,
      lostpointercapture,
      pointerleave,
      clickCapture,
    },
  };
}
