/**
 * 液态玻璃表面全局指针高光追踪（app/composables/useGlassGlint.ts）
 * 职责：在支持悬停的精细指针设备且未开启减少动效/降低透明偏好时，全局监听 `pointermove`，
 * 通过 `requestAnimationFrame` 合批计算指针相对玻璃元素的局部坐标（`--glint-x` / `--glint-y`）
 * 并标记 `data-glint`，驱动 `glass-overlays.css` 中的径向微光跟随效果。
 */
import { onMounted, onScopeDispose } from 'vue'

/** 在根组件挂载期间启用全局玻璃高光追踪，并在作用域销毁时彻底解绑所有监听 */
export function useGlassGlint() {
  let stop: (() => void) | undefined
  onMounted(() => {
    // 仅在具备精细指针悬停能力且无障碍偏好均允许动效与半透明时激活监听
    const allowed = matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference) and (prefers-reduced-transparency: no-preference)')
    let surface: HTMLElement | null = null
    let frame = 0
    let x = 0
    let y = 0
    // 取消待执行帧并清除上一个高亮表面的 data-glint 标记
    function clear() {
      cancelAnimationFrame(frame)
      frame = 0
      if (surface) delete surface.dataset.glint
      surface = null
    }
    // 追踪非触控指针命中的玻璃载体，通过单帧 rAF 节流读取布局矩形并写入高光坐标变量
    function move(event: PointerEvent) {
      const target = event.pointerType !== 'touch' && event.target instanceof Element
        ? event.target.closest<HTMLElement>('.liquid-glass-button, .liquid-glass-island, .glass-command')
        : null
      if (target !== surface) clear()
      surface = target
      if (!surface) return
      x = event.clientX
      y = event.clientY
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (!surface) return
        const bounds = surface.getBoundingClientRect()
        surface.style.setProperty('--glint-x', (x - bounds.left) + 'px')
        surface.style.setProperty('--glint-y', (y - bounds.top) + 'px')
        surface.dataset.glint = ''
      })
    }
    // 响应系统无障碍设置或输入设备能力变化，动态挂载/卸载 passive 指针监听
    function configure() {
      clear()
      document.removeEventListener('pointermove', move)
      if (allowed.matches) document.addEventListener('pointermove', move, { passive: true })
    }
    configure()
    allowed.addEventListener('change', configure)
    document.addEventListener('pointerleave', clear)
    stop = () => {
      clear()
      allowed.removeEventListener('change', configure)
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerleave', clear)
    }
  })
  onScopeDispose(() => stop?.())
}
