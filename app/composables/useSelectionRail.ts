/**
 * 列表选中轨道位置测量组合式函数（app/composables/useSelectionRail.ts）
 * 职责：借助 MutationObserver 与 ResizeObserver 监听目标容器的 DOM 变动、选中属性变化与尺寸缩放，
 * 计算匹配选择器的当前激活项 `offsetTop` 与 `offsetHeight`，输出 `--rail-top` / `--rail-height`
 * 内联样式变量供 `glass-overlays.css` 中的 `.selection-rail::before` 平滑滑动定位。
 */
import { ref, type CSSProperties } from 'vue'
import { useMutationObserver, useResizeObserver } from '@vueuse/core'

/**
 * 为指定容器内的当前激活项持续同步滑动背景轨道坐标。
 *
 * @param selector 用于定位激活项的 CSS 选择器（如 `[aria-selected="true"]` 或 `[data-current="true"]`）
 */
export function useSelectionRail(selector: string) {
  const list = ref<HTMLElement>()
  const style = ref<CSSProperties>()
  // 读取激活项几何信息，仅当 top 或 height 发生变化时才更新 style Ref 避免冗余重渲染
  function measure() {
    const item = list.value?.querySelector<HTMLElement>(selector)
    const top = item?.offsetTop
    const height = item?.offsetHeight
    if (style.value?.['--rail-top'] === top && style.value?.['--rail-height'] === height) return
    style.value = item ? { '--rail-top': top, '--rail-height': height } : undefined
  }
  // The dialog portal renders these options in its own slot update cycle.
  useMutationObserver(list, measure, {
    childList: true, subtree: true, attributeFilter: ['aria-selected', 'data-current'],
  })
  useResizeObserver(list, measure)
  return { list, style }
}
