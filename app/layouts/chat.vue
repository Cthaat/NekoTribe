<!--
  聊天页专用全视口布局（app/layouts/chat.vue）
  职责：将根容器锁定在 100dvh 且禁用外层滚动，把滚动权完全交由聊天会话列表与消息区独立管理；
  移动端提供精简顶栏与底部标签栏，桌面端呈现左侧常驻导航栏与圆角内嵌主内容区。
-->
<script setup lang="ts">
import AppSidebar from '@/components/AppSidebar.vue';
import MobileTabBar from '@/components/MobileTabBar.vue';
import LanguageTriggerIcon from '@/components/LanguageTriggerIcon.vue';
import ColorModeIcon from '@/components/ColorModeIcon.vue';

// 读取多语言上下文以渲染移动端聊天顶栏标题
const { t } = useAppLocale();
</script>

<template>
  <div class="flex h-dvh min-h-dvh w-full flex-col overflow-hidden bg-[var(--shell-frame)] text-foreground">
    <!-- 移动端聊天顶栏：展示模块标题及语言/明暗模式快速切换 -->
    <header class="glass-bar-scrim flex h-[54px] shrink-0 items-center justify-between bg-background/70 px-4 backdrop-blur-xl md:hidden">
      <h1 class="text-base font-semibold tracking-tight">{{ t('nav.main.chat') }}</h1>
      <div class="flex items-center gap-1.5">
        <LanguageTriggerIcon />
        <ColorModeIcon />
      </div>
    </header>
    <!-- 主体双栏区：桌面端左侧常驻侧边栏 + 右侧全高裁剪主内容宿主 -->
    <div class="flex min-h-0 w-full flex-1">
      <AppSidebar class="hidden h-dvh shrink-0 md:flex" />

      <main data-page-content class="min-h-0 min-w-0 flex-1 overflow-hidden bg-background pb-20 md:my-2 md:mr-2 md:h-[calc(100dvh-16px)] md:rounded-[28px] md:p-3">
        <slot />
      </main>
    </div>

    <!-- 移动端底部主导航栏 -->
    <MobileTabBar />
  </div>
</template>
