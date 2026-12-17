<!--
  图表图例渲染组件（ChartLegendContent）
  从上级 ChartContainer 注入的 ChartContext 读取系列配置，按条目展示自定义图标或色块及标签；
  通过 onMounted 延迟计算容器选择器以规避 SSR 阶段的 DOM 依赖并支持 top/bottom 垂直对齐。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { computed, onMounted, ref } from 'vue';
import { cn } from '@/lib/utils';
import { useChart } from '.';

const props = withDefaults(
  defineProps<{
    hideIcon?: boolean;
    nameKey?: string;
    verticalAlign?: 'bottom' | 'top';
    class?: HTMLAttributes['class'];
  }>(),
  {
    verticalAlign: 'bottom'
  }
);

// 从父级 ChartContainer 上下文获取图表唯一 ID 与系列配置表
const { id, config } = useChart();

// 将 config 映射为图例渲染列表，允许通过 nameKey 覆盖条目 key
const payload = computed(() =>
  Object.entries(config.value).map(([key]) => ({
    key: props.nameKey || key,
    itemConfig: config.value[key]
  }))
);

// 客户端挂载后再生成 Unovis 容器选择器，同时作为模板 v-if 的客户端就绪守卫
const containerSelector = ref('');
onMounted(() => {
  containerSelector.value = `[data-chart="chart-${id}"]>[data-vis-xy-container]`;
});
</script>

<template>
  <div
    v-if="containerSelector"
    :class="
      cn(
        'flex items-center justify-center gap-4',
        verticalAlign === 'top' ? 'pb-3' : 'pt-3',
        props.class
      )
    "
  >
    <div
      v-for="{ key, itemConfig } in payload"
      :key="key"
      :class="
        cn(
          '[&>svg]:text-muted-foreground flex items-center gap-1.5 [&>svg]:h-3 [&>svg]:w-3'
        )
      "
    >
      <component
        :is="itemConfig?.icon"
        v-if="itemConfig?.icon && !hideIcon"
      />
      <div
        v-else-if="!hideIcon"
        class="h-2 w-2 shrink-0 rounded-[2px]"
        :style="{ backgroundColor: itemConfig?.color }"
      />

      {{ itemConfig?.label }}
    </div>
  </div>
</template>
