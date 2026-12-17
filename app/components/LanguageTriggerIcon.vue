<!--
  语言切换下拉按钮组件（LanguageTriggerIcon）
  职责：在导航栏/工具栏中以 Liquid Glass 图标按钮形式提供多语言切换入口，展开语言列表并标记当前激活语言。
  上游/下游：依赖 useAppLocale() 读取 locale、localeOptions 并调用 setAppLocale() 切换应用语言环境。
-->
<script setup lang="ts">
import { Icon } from '@iconify/vue';
import LiquidGlassIconButton from '@/components/glass/LiquidGlassIconButton.vue';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Check } from 'lucide-vue-next';

// 从全局语言环境 composable 获取当前语言码、可选语言列表及切换方法
const { t, locale, localeOptions, setAppLocale } =
  useAppLocale();
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <LiquidGlassIconButton :aria-label="t('preferences.language.toggle')">
        <Icon
          icon="lucide:languages"
          class="h-[1.15rem] w-[1.15rem]"
        />
        <span class="sr-only">{{
          t('preferences.language.toggle')
        }}</span>
      </LiquidGlassIconButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="w-40">
      <DropdownMenuItem
        v-for="option in localeOptions"
        :key="option.code"
        :data-active="option.code === locale"
        class="flex items-center justify-between"
        @select="() => setAppLocale(option.code)"
      >
        <span>{{ option.name }}</span>
        <Check
          v-if="option.code === locale"
          class="h-4 w-4 text-primary"
        />
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
