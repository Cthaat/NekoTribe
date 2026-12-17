<!--
  Sidebar 全局状态提供者与布局根容器。
  负责协调桌面端受控/非受控展开态（并持久化至 Cookie）、移动端断点检测与抽屉开关、Cmd/Ctrl+B 全局快捷键，
  同时通过 provideSidebarContext 向下广播上下文、注入侧边栏宽度 CSS 变量并包裹零延迟 TooltipProvider。
-->
<script setup lang="ts">
import { useEventListener, useMediaQuery, useVModel } from '@vueuse/core'
import { computed, type HTMLAttributes, type Ref, ref } from 'vue'
import { cn } from '@/lib/utils'
import { TooltipProvider } from '@/components/ui/tooltip'
import { provideSidebarContext, SIDEBAR_COOKIE_MAX_AGE, SIDEBAR_COOKIE_NAME, SIDEBAR_KEYBOARD_SHORTCUT, SIDEBAR_WIDTH, SIDEBAR_WIDTH_ICON } from './utils'

const props = withDefaults(defineProps<{
  defaultOpen?: boolean
  open?: boolean
  class?: HTMLAttributes['class']
}>(), {
  defaultOpen: true,
  open: undefined,
})

const emits = defineEmits<{
  'update:open': [open: boolean]
}>()

// 监听视口宽度区分移动端抽屉模式与桌面端常驻模式
const isMobile = useMediaQuery('(max-width: 768px)')
const openMobile = ref(false)

// 当外部未显式传入 open 时开启 passive 内部维护模式，兼顾受控（v-model:open）与非受控（defaultOpen）用法
const open = useVModel(props, 'open', emits, {
  defaultValue: props.defaultOpen ?? false,
  passive: (props.open === undefined) as false,
}) as Ref<boolean>

// 更新桌面端展开态并将偏好写入 7 天有效期的 Cookie，供 SSR/刷新后恢复
function setOpen(value: boolean) {
  open.value = value // emits('update:open', value)

  // This sets the cookie to keep the sidebar state.
  document.cookie = `${SIDEBAR_COOKIE_NAME}=${open.value}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}`
}

// 独立控制移动端 Sheet 抽屉显隐，避免污染桌面端持久化的展开状态
function setOpenMobile(value: boolean) {
  openMobile.value = value
}

// Helper to toggle the sidebar.
// 根据当前设备形态分流切换移动端抽屉或桌面端折叠态
function toggleSidebar() {
  return isMobile.value ? setOpenMobile(!openMobile.value) : setOpen(!open.value)
}

// 注册全局快捷键（macOS Cmd+B / Windows Ctrl+B）以快速折叠或展开侧边栏
useEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key === SIDEBAR_KEYBOARD_SHORTCUT && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    toggleSidebar()
  }
})

// We add a state so that we can do data-state="expanded" or "collapsed".
// This makes it easier to style the sidebar with Tailwind classes.
const state = computed(() => open.value ? 'expanded' : 'collapsed')

// 向下游所有 Sidebar 子组件注入统一响应式状态与操作方法
provideSidebarContext({
  state,
  open,
  setOpen,
  isMobile,
  openMobile,
  setOpenMobile,
  toggleSidebar,
})
</script>

<template>
  <!-- 设为零延迟使图标折叠态下悬停菜单项能即时弹出 Tooltip -->
  <TooltipProvider :delay-duration="0">
    <div data-slot="sidebar-wrapper" :style="{
      '--sidebar-width': SIDEBAR_WIDTH,
      '--sidebar-width-icon': SIDEBAR_WIDTH_ICON,
    }" :class="cn('group/sidebar-wrapper has-data-[variant=inset]:bg-sidebar flex min-h-svh w-full', props.class)"
      v-bind="$attrs">
      <slot />
    </div>
  </TooltipProvider>
</template>
