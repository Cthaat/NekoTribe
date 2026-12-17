<!--
  新动态提示 / 返回顶部悬浮胶囊（NewPostsPill）：
  - 居中悬浮于内容区顶部（通过响应式中大屏左内边距适配侧边导航栏宽度），外层 `pointer-events-none` 避免遮挡下方列表交互，仅按钮本体可点击。
  - 依托 `pill-spring` 过渡与 `LiquidGlassButton`（`tinted` 材质）展示；文案按“自定义 label > 未读计数 count > 返回顶部兜底文案”优先级推导。
-->
<script setup lang="ts">
import { computed } from 'vue';
import { ArrowUp } from 'lucide-vue-next';
import LiquidGlassButton from '@/components/glass/LiquidGlassButton.vue';

const props = withDefaults(
  defineProps<{
    visible: boolean;
    count?: number;
    label?: string;
  }>(),
  {
    count: 0,
    label: undefined
  }
);

const emit = defineEmits<{
  (e: 'click'): void;
}>();

const { t } = useAppLocale();

// 展示文案优先级：显式 label > 正数未读新帖计数 > 默认“返回顶部”文案
const displayText = computed(() => {
  if (props.label) return props.label;
  if (props.count > 0) return t('motion.newPostsCount', { count: props.count });
  return t('motion.backToTop');
});
</script>

<template>
  <Transition name="pill-spring">
    <div
      v-if="visible"
      class="pointer-events-none fixed inset-x-0 top-[68px] z-30 flex justify-center md:top-4 md:pl-[72px] lg:pl-[220px]"
    >
      <LiquidGlassButton
        material="tinted"
        size="sm"
        class="pointer-events-auto bg-primary text-primary-foreground shadow-lg"
        @click="emit('click')"
      >
        <span class="relative z-10 inline-flex items-center gap-1.5">
          <ArrowUp class="size-3.5 shrink-0" />
          <span>{{ displayText }}</span>
        </span>
      </LiquidGlassButton>
    </div>
  </Transition>
</template>
