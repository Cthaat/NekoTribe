/**
 * Sidebar 侧边栏共享常量与依赖注入上下文定义。
 * 集中声明 Cookie 持久化配置、桌面/移动端/图标栏默认宽度、折叠快捷键，以及基于 Reka-UI createContext 的强类型注入对。
 */
import type { ComputedRef, Ref } from 'vue'
import { createContext } from 'reka-ui'

/** 侧边栏展开态持久化 Cookie 键名 */
export const SIDEBAR_COOKIE_NAME = 'sidebar_state'
/** Cookie 有效期：7 天（单位：秒） */
export const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7
/** 桌面端展开时的默认宽度 */
export const SIDEBAR_WIDTH = '16rem'
/** 移动端 Sheet 抽屉默认宽度 */
export const SIDEBAR_WIDTH_MOBILE = '18rem'
/** 桌面端折叠为图标模式时的宽度 */
export const SIDEBAR_WIDTH_ICON = '3rem'
/** 配合 Ctrl/Cmd 切换侧边栏的全局快捷键字母 */
export const SIDEBAR_KEYBOARD_SHORTCUT = 'b'

/**
 * Sidebar 强类型上下文注入与消费钩子。
 * 由 SidebarProvider 提供状态，供 Sidebar、SidebarTrigger、SidebarRail、SidebarMenuButton 等后代组件消费。
 */
export const [useSidebar, provideSidebarContext] = createContext<{
  state: ComputedRef<'expanded' | 'collapsed'>
  open: Ref<boolean>
  setOpen: (value: boolean) => void
  isMobile: Ref<boolean>
  openMobile: Ref<boolean>
  setOpenMobile: (value: boolean) => void
  toggleSidebar: () => void
}>('Sidebar')
