import { ref } from 'vue';

export function reorderArray<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const copy = items.slice();
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= copy.length ||
    toIndex >= copy.length ||
    fromIndex === toIndex
  ) {
    return copy;
  }
  const [moved] = copy.splice(fromIndex, 1);
  if (moved !== undefined) {
    copy.splice(toIndex, 0, moved);
  }
  return copy;
}

export function useDragReorder(onReorder: (from: number, to: number) => void) {
  const draggingIndex = ref<number | null>(null);
  const overIndex = ref<number | null>(null);
  const dragOffset = ref({ x: 0, y: 0 });

  interface ActiveDrag {
    id: number;
    el: HTMLElement;
    index: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    started: boolean;
  }

  let active: ActiveDrag | undefined;

  function reset() {
    active = undefined;
    draggingIndex.value = null;
    overIndex.value = null;
    dragOffset.value = { x: 0, y: 0 };
  }

  function onPointerDown(index: number, e: PointerEvent) {
    if (active || !e.isPrimary || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, button, a, select, label')) return;
    const el = e.currentTarget as HTMLElement | null;
    if (!el) return;
    active = {
      id: e.pointerId,
      el,
      index,
      startX: e.clientX,
      startY: e.clientY,
      originX: e.clientX,
      originY: e.clientY,
      started: false,
    };
  }

  function onPointerMove(e: PointerEvent) {
    if (!active || active.id !== e.pointerId) return;
    if (!active.started) {
      if (Math.hypot(e.clientX - active.startX, e.clientY - active.startY) < 6) return;
      active.started = true;
      draggingIndex.value = active.index;
      overIndex.value = active.index;
      try {
        active.el.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore in synthetic pointer environments.
      }
    }

    dragOffset.value = {
      x: e.clientX - active.originX,
      y: e.clientY - active.originY,
    };

    const parent = active.el.parentElement;
    if (!parent) return;
    const items = parent.querySelectorAll<HTMLElement>('[data-reorder-index]');
    for (const item of items) {
      const idx = Number(item.dataset.reorderIndex);
      if (!Number.isInteger(idx)) continue;
      const r = item.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
        overIndex.value = idx;
        if (idx !== active.index) {
          onReorder(active.index, idx);
          active.index = idx;
          draggingIndex.value = idx;
          active.originX = e.clientX;
          active.originY = e.clientY;
          dragOffset.value = { x: 0, y: 0 };
        }
        break;
      }
    }
  }

  function onPointerUp(e: PointerEvent) {
    if (!active || active.id !== e.pointerId) return;
    try {
      active.el.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore already released capture.
    }
    reset();
  }

  function onPointerCancel(e: PointerEvent) {
    if (!active || active.id !== e.pointerId) return;
    reset();
  }

  return {
    draggingIndex,
    overIndex,
    dragOffset,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  };
}
