<!--
  文件职责：全局颜色主题切换按钮组件，通过下拉菜单在浅色、深色与跟随系统三种模式间切换。
  核心流程：绑定 Nuxt colorMode.preference 状态，并借助 CSS dark: 变体旋转缩放过渡无缝切换月亮/太阳图标。
  上下游交互：放置于顶部导航与偏好入口处，直接修改全局 colorMode 偏好并由主题插件持久化。
-->
<script setup lang="ts">
import { Icon } from '@iconify/vue'
import LiquidGlassIconButton from '@/components/glass/LiquidGlassIconButton.vue'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Check } from 'lucide-vue-next'

const colorMode = useColorMode()
const { t } = useAppLocale()

/** 可选配色方案列表，label 对应国际化文案 key */
const modes = [
  { value: 'light', label: 'preferences.theme.light' },
  { value: 'dark', label: 'preferences.theme.dark' },
  { value: 'system', label: 'preferences.theme.system' }
] as const
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <!-- 触发按钮：通过 dark: 变体控制月亮与太阳图标的交叉旋转显隐 -->
      <LiquidGlassIconButton class="relative" :aria-label="t('preferences.theme.toggle')">
        <Icon icon="radix-icons:moon"
          class="h-[1.15rem] w-[1.15rem] rotate-0 scale-100 transition-all dark:-rotate-90 dark:scale-0" />
        <Icon icon="radix-icons:sun"
          class="absolute h-[1.15rem] w-[1.15rem] rotate-90 scale-0 transition-all dark:rotate-0 dark:scale-100" />
        <span class="sr-only">{{ t('preferences.theme.toggle') }}</span>
      </LiquidGlassIconButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-40">
      <DropdownMenuItem
        v-for="mode in modes"
        :key="mode.value"
        :data-active="colorMode.preference === mode.value"
        class="flex items-center justify-between"
        @click="colorMode.preference = mode.value"
      >
        <span>{{ t(mode.label) }}</span>
        <Check
          v-if="colorMode.preference === mode.value"
          class="h-4 w-4 text-primary"
        />
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
