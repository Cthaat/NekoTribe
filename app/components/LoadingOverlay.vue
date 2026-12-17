<!--
  全屏加载遮罩组件（LoadingOverlay）
  职责：在全局异步提交或初始化期间覆盖视口以阻断重复操作，并向用户与辅助技术展示当前处理文案。
  上游/下游：接收可选提示文本 text（缺省使用国际化 common.processing）与预留展示变体 variant。
  关键不变量：根节点设置 role="status" 与 aria-live="polite"，确保屏幕阅读器温和播报加载态变化。
-->
<script setup lang="ts">
import { Loader2 } from 'lucide-vue-next';

// 接收自定义加载文案与变体标识；未传 text 时模板回退至默认“处理中”文案
defineProps<{
  text?: string;
  variant?: 'overlay' | 'inline';
}>();

const { t } = useAppLocale();
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-background/70 backdrop-blur-md transition-opacity"
    role="status"
    aria-live="polite"
  >
    <div
      class="flex flex-col items-center gap-3 rounded-2xl border border-border/60 bg-card/95 px-8 py-6 shadow-xl"
    >
      <Loader2 class="h-7 w-7 animate-spin text-primary" />
      <p class="text-sm font-medium text-foreground">
        {{ text || t('common.processing') }}
      </p>
    </div>
  </div>
</template>
