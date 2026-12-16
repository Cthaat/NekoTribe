/**
 * 液态玻璃横向滑动选择手势控制器（app/composables/useLiquidScrub.ts）
 * 职责：为分段控件与底部导航栏提供按压拖动选中的物理手感，包括边界 tanh 阻尼回弹、
 * 基于瞬时速度的惯性吸附预测、纵向滚动与横向拖动意图分流、松手后幽灵 click 拦截，
 * 以及供 `tailwind.css` 消费的弹性拉伸与高光 CSS 变量计算。
 */
import { computed, ref, type Ref } from 'vue';

/** 计算带边界阻尼的连续索引：超出 [0, last] 时按 tanh 曲线衰减拉动幅度（减少动效模式下直接硬钳制） */
export function resistedIndex(index: number, last: number, reduced: boolean) {
  const edge = Math.max(0, Math.min(last, index));
  const excess = index - edge;
  return edge + (reduced ? 0 : 0.24 * Math.tanh(excess));
}

/** 结合松手位置与惯性速度预测落点（速度偏移上限 ±0.7 格），返回距离最近的可用项索引 */
export function snapIndex(position: number, speed: number, enabled: number[]) {
  const predicted = position + Math.max(-0.7, Math.min(0.7, speed * 75));
  return enabled.reduce((best, index) =>
    Math.abs(predicted - index) < Math.abs(predicted - best) ? index : best, enabled[0] ?? -1);
}

/**
 * 绑定液态滑动手势状态与指针事件处理器。
 *
 * @param active 当前已选中的目标索引 Ref
 * @param select 滑动松手确认切换后触发的选择回调
 */
export function useLiquidScrub(active: Ref<number>, select: (index: number) => void) {
  const preview = ref<number | null>(null);
  const speed = ref(0);
  const position = computed(() => preview.value ?? active.value);
  let drag: { id: number; x: number; y: number; left: number; width: number; count: number;
    lastX: number; time: number; moved: boolean; reduced: boolean; items: HTMLElement[] } | undefined;
  let suppressClick = false;

  // 仅响应主指针左键无修饰键按下，捕获指针并以首项几何尺寸作为等宽步长基准
  function pointerdown(e: PointerEvent) {
    if (drag || !e.isPrimary || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const root = e.currentTarget as HTMLElement;
    const items = Array.from(root.querySelectorAll<HTMLElement>('[data-scrub-item]'));
    const target = (e.target as Element).closest<HTMLElement>('[data-scrub-item]');
    if (!target || target.matches(':disabled')) return;
    const { left, width } = items[0]!.getBoundingClientRect();
    if (!width) return;
    suppressClick = false;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left, width, count: items.length,
      lastX: e.clientX, time: e.timeStamp, moved: false, items, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
    target.setPointerCapture(e.pointerId);
    preview.value = items.indexOf(target);
  }

  // 清空拖动上下文并恢复未按压态
  function clear() {
    drag = undefined;
    preview.value = null;
    speed.value = 0;
  }

  // 手势被系统取消、失去指针捕获或判定为纵向滚动时中止，并标记拦截随后可能派发的 click
  function cancel(e: PointerEvent) {
    if (drag?.id !== e.pointerId) return;
    suppressClick = true;
    clear();
  }

  // 处理拖动位移：先区分纵向滚动（dy > 6 且占优则让渡给页面滚动）与横向滑动，再计算速度与阻尼预览位置
  function pointermove(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    if (!drag.moved) {
      const dx = Math.abs(e.clientX - drag.x), dy = Math.abs(e.clientY - drag.y);
      if (dy > 6 && dy > dx) return cancel(e);
      if (dx < 5) return;
      drag.moved = true;
    }
    speed.value = (e.clientX - drag.lastX) / drag.width / Math.max(8, e.timeStamp - drag.time);
    preview.value = resistedIndex((e.clientX - drag.left) / drag.width - 0.5, drag.count - 1, drag.reduced);
    drag.lastX = e.clientX;
    drag.time = e.timeStamp;
  }

  // 松手结算：仅过滤仍在文档中且未禁用的选项，结合 90ms 内的末速度计算吸附目标并抑制紧随其后的 click
  function pointerup(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    if (drag.moved) {
      const enabled = drag.items.flatMap((item, i) => item.isConnected && !item.matches(':disabled') ? [i] : []);
      const index = snapIndex((e.clientX - drag.left) / drag.width - 0.5,
        e.timeStamp - drag.time < 90 ? speed.value : 0, enabled);
      suppressClick = true;
      if (index >= 0) select(index);
    }
    clear();
  }

  // 在捕获阶段吞掉拖动结束后浏览器合成的点击事件（detail > 0），保留键盘触发的 click（detail === 0）
  function clickCapture(e: MouseEvent) {
    if (suppressClick && e.detail > 0) {
      e.preventDefault();
      e.stopPropagation();
    }
    suppressClick = false;
  }

  // 根据当前位置与拖动速度计算指示胶囊的水平位移、保面积弹性拉伸比例与高光偏移
  const pillStyle = computed(() => {
    const stretch = 1 + Math.min(0.16, Math.abs(speed.value) * 12);
    return { '--scrub-x': position.value * 100 + '%', '--stretch-x': stretch,
      '--stretch-y': 1 / stretch, '--glint-x': 50 + Math.max(-18, Math.min(18, speed.value * 2000)) + '%' };
  });
  // 按各选项与当前指示胶囊的距离计算 [0, 1] 邻近度，驱动字体颜色混合与微幅放大
  function itemStyle(index: number) {
    if (preview.value === null) return;
    const proximity = Math.max(0, 1 - Math.abs(index - position.value));
    return { '--proximity': proximity, '--active-mix': proximity * 100 + '%' };
  }
  return { events: { pointerdown, pointermove, pointerup, pointercancel: cancel, lostpointercapture: cancel,
    clickCapture, dragstart: (e: DragEvent) => { if (drag) e.preventDefault(); } },
    pressed: computed(() => preview.value !== null), pillStyle, itemStyle };
}
