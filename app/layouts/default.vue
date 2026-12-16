<!--
  应用默认外壳布局（app/layouts/default.vue）
  职责：提供全站通用的双区极简内嵌外壳——移动端展示吸顶半透明顶栏、搜索入口与底部标签栏，
  桌面端展示左侧粘性导航栏（含命令面板搜索插槽）与圆角主内容画布；
  并根据去除语言前缀后的路由分类自动切换内容区最大宽度（聊天 1160px / 宽工具页 920px / 信息流 640px）。
-->
<script setup lang="ts">
import { computed, ref } from 'vue';
import { PawPrint, Search } from 'lucide-vue-next';
import AppSidebar from '@/components/AppSidebar.vue';
import AppCommandPalette from '@/components/AppCommandPalette.vue';
import MobileTabBar from '@/components/MobileTabBar.vue';
import LanguageTriggerIcon from '@/components/LanguageTriggerIcon.vue';
import ColorModeIcon from '@/components/ColorModeIcon.vue';
import LiquidGlassIconButton from '@/components/glass/LiquidGlassIconButton.vue';

const { t } = useAppLocale();
const route = useRoute();
const localePath = useLocalePath();
// 控制全局快捷搜索命令面板（Ctrl/Cmd + K）的打开状态
const paletteOpen = ref(false);

// 剥离 /zh 或 /en 语言路径前缀，确保不同语言下的路由宽度分类规则一致
const normalizedPath = computed(() =>
  route.path.replace(/^\/(zh|en)(?=\/|$)/, '') || '/'
);

// 发现、群组、账号、审核、AI、关于与猫语等工具型页面使用 920px 较宽容器
const isWideToolRoute = computed(() =>
  ['/discover', '/groups', '/account', '/moderation', '/ai/', '/about', '/meow'].some(prefix =>
    normalizedPath.value.startsWith(prefix)
  )
);

// 聊天相关路由在默认布局下使用 1160px 宽屏容器
const isChatRoute = computed(() => normalizedPath.value.startsWith('/chat'));
</script>

<template>
  <div class="min-h-dvh w-full bg-[var(--shell-frame)] text-foreground overflow-x-clip">
    <!-- Mobile lightweight translucent top bar -->
    <header
      class="glass-bar-scrim sticky top-0 z-30 bg-background/70 px-3 backdrop-blur-xl md:hidden"
    >
      <div class="flex h-[54px] items-center justify-between gap-2">
        <NuxtLink
          :to="localePath('/')"
          class="flex items-center gap-2 rounded-full py-1 pr-2"
          aria-label="NekoTribe"
        >
          <span class="flex size-8 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <PawPrint class="size-4" />
          </span>
          <span class="text-[16px] font-semibold tracking-tight text-foreground">
            {{ t('app.brand.name') }}
          </span>
        </NuxtLink>

        <div class="flex shrink-0 items-center gap-1.5">
          <LiquidGlassIconButton
            :aria-label="t('commandPalette.title')"
            aria-haspopup="dialog"
            aria-keyshortcuts="Control+K Meta+K"
            :aria-expanded="paletteOpen"
            @click="paletteOpen = true"
          >
            <Search class="size-[18px]" />
          </LiquidGlassIconButton>
          <LanguageTriggerIcon />
          <ColorModeIcon />
        </div>
      </div>

    </header>

    <!-- Desktop dual-zone minimal inset shell -->
    <div class="flex min-h-dvh w-full">
      <AppSidebar class="sticky top-0 hidden h-dvh shrink-0 md:flex">
        <template #search>
          <button
            type="button"
            :aria-label="t('commandPalette.title')"
            aria-haspopup="dialog"
            aria-keyshortcuts="Control+K Meta+K"
            :aria-expanded="paletteOpen"
            class="pressable flex h-[42px] items-center justify-center gap-3 rounded-full px-2.5 text-sm font-medium text-muted-foreground hover:bg-accent/65 hover:text-foreground lg:justify-start lg:px-3.5"
            @click="paletteOpen = true"
          >
            <Search aria-hidden="true" class="size-5 shrink-0" />
            <span class="hidden truncate lg:inline">{{ t('common.search') }}</span>
          </button>
        </template>
      </AppSidebar>

      <main data-page-content
        class="min-w-0 flex-1 bg-background pb-24 md:my-2 md:mr-2 md:min-h-[calc(100dvh-16px)] md:rounded-[28px] md:pb-8 md:overflow-x-clip"
      >
        <div
          class="mx-auto w-full"
          :class="
            isChatRoute
              ? 'max-w-[1160px]'
              : isWideToolRoute
                ? 'max-w-[920px]'
                : 'max-w-[640px]'
          "
        >
          <slot />
        </div>
      </main>
    </div>

    <!-- 移动端底部主导航与全局命令面板对话框 -->
    <MobileTabBar />
    <AppCommandPalette v-model:open="paletteOpen" />
  </div>
</template>
