/**
 * 底部抽屉下拉关闭手势控制器（app/composables/useSheetDrag.ts）
 * 职责：在抽屉顶部拖动手柄上捕获主指针的纵向位移，实时输出向下的非负偏移量 `offset`；
 * 松手时若下拉距离达到 64px 阈值则调用 `dismiss()` 关闭抽屉，否则回弹归零。
 */
import { ref, type Ref } from 'vue'

/**
 * 创建底部抽屉拖拽手势状态与指针事件回调。
 *
 * @param handle 拖动手柄元素引用（用于 setPointerCapture 防止指针移出失焦）
 * @param dismiss 达到关闭阈值时触发的关闭回调
 */
export function useSheetDrag(handle: Ref<HTMLElement | undefined>, dismiss: () => void) {
  const offset = ref(0)
  let pointer: number | undefined
  let origin = 0
  // 仅响应主指针主键按下，记录起始纵坐标并捕获该指针后续移动事件
  function start(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || !handle.value) return
    pointer = event.pointerId
    origin = event.clientY
    handle.value.setPointerCapture(pointer)
  }
  // 将拖拽偏移钳制在非负范围（禁止向上拖离底部）
  function move(event: PointerEvent) {
    if (event.pointerId === pointer) offset.value = Math.max(0, event.clientY - origin)
  }
  // 指针中断或结束后释放活动指针并复位位移
  function cancel(event: PointerEvent) {
    if (event.pointerId !== pointer) return
    pointer = undefined
    offset.value = 0
  }
  // 结算总下拉距离：复位位移后若 >= 64px 则关闭抽屉
  function finish(event: PointerEvent) {
    if (event.pointerId !== pointer) return
    const distance = event.clientY - origin
    cancel(event)
    if (distance >= 64) dismiss()
  }
  return { offset, start, move, finish, cancel }
}
