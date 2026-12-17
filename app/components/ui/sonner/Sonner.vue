<!--
  全局 Toast 通知容器组件，基于 vue-sonner 的 Toaster 封装。
  自动联动 Nuxt useColorMode 解析明暗主题，并将各状态（normal/info/success/warning/error）视觉变量覆写为项目统一的 Liquid Glass 毛玻璃浮层风格。
-->
<script lang="ts" setup>
import { computed } from 'vue'
import { Toaster as Sonner, type ToasterProps } from 'vue-sonner'
import 'vue-sonner/style.css'

const props = defineProps<ToasterProps>()
const colorMode = useColorMode()

// 优先尊重调用方显式传入的 light/dark 主题，否则跟随全局 colorMode 实时切换
const resolvedTheme = computed<'light' | 'dark'>(() => {
  if (props.theme === 'light' || props.theme === 'dark') {
    return props.theme
  }
  return colorMode.value === 'dark' ? 'dark' : 'light'
})
</script>

<template>
  <!-- 注入 Liquid Glass 浮层类与 CSS 令牌变量，同时允许 props.toastOptions 覆盖局部配置 -->
  <Sonner
    class="toaster group"
    v-bind="props"
    :theme="resolvedTheme"
    :toast-options="{
      class: 'liquid-glass-popover glass-toast',
      style: {
        borderRadius: '16px',
        boxShadow: 'var(--glass-shadow)',
      },
      ...props.toastOptions,
    }"
    :style="{
      '--normal-bg': 'var(--glass-popover-bg)',
      '--normal-text': 'var(--foreground)',
      '--normal-border': 'var(--divider)',
      '--info-bg': 'var(--glass-popover-bg)',
      '--info-text': 'var(--foreground)',
      '--info-border': 'var(--divider)',
      '--success-bg': 'var(--glass-popover-bg)',
      '--success-text': 'var(--foreground)',
      '--success-border': 'var(--divider)',
      '--warning-bg': 'var(--glass-popover-bg)',
      '--warning-text': 'var(--foreground)',
      '--warning-border': 'var(--divider)',
      '--error-bg': 'var(--glass-popover-bg)',
      '--error-text': 'var(--destructive)',
      '--error-border': 'var(--divider)',
      '--border-radius': '16px',
    }"
  />
</template>
