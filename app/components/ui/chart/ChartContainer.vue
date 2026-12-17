<!--
  图表容器根组件（基于 Unovis + Reka-UI Context 封装）
  负责生成作用域唯一的 data-chart 标识、向子孙图表组件提供 ChartContext（id 与 config），
  注入 Unovis CSS 变量以重置默认 Tooltip 壳层并按 cursor 开关控制十字准线，同时挂载 ChartStyle 注入主题色变量。
-->
<script lang="ts">
import type { HTMLAttributes } from 'vue';
import { computed, toRefs } from 'vue';
import { useId } from 'reka-ui';
import type { ChartConfig } from '.';
import { cn } from '@/lib/utils';
import { provideChartContext } from '.';
import ChartStyle from './ChartStyle.vue';
</script>

<script setup lang="ts">
const props = defineProps<{
  id?: HTMLAttributes['id'];
  class?: HTMLAttributes['class'];
  config: ChartConfig;
  cursor?: boolean;
}>();

// 声明默认作用域插槽类型，向内部 Unovis 图表暴露唯一 id 与响应式 config
defineSlots<{
  default: {
    id: string;
    config: ChartConfig;
  };
}>();

// 解构出响应式的 config Ref，确保后续配置变更同步传递至上下文
const { config } = toRefs(props);
// 生成跨 SSR/CSR 一致的唯一标识，并移除冒号以构造合法的 CSS 属性选择器值
const uniqueId = useId();
const chartId = computed(
  () => `chart-${props.id || uniqueId.replace(/:/g, '')}`
);

// 向 ChartStyle、ChartLegendContent 等后代组件注入图表上下文
provideChartContext({
  id: uniqueId,
  config
});
</script>

<template>
  <div
    data-slot="chart"
    :data-chart="chartId"
    :class="
      cn(
        '[&_.tick_text]:!fill-muted-foreground [&_.tick_line]:!stroke-border/50 flex h-full w-full min-w-0 max-w-full flex-col justify-center overflow-hidden text-xs [&_[data-vis-xy-container]]:h-full [&_[data-vis-single-container]]:h-full [&_[data-vis-xy-container]]:w-full [&_[data-vis-single-container]]:w-full',
        props.class
      )
    "
    :style="{
      '--vis-tooltip-padding': '0px',
      '--vis-tooltip-background-color': 'transparent',
      '--vis-tooltip-border-color': 'transparent',
      '--vis-tooltip-text-color': 'none',
      '--vis-tooltip-shadow-color': 'none',
      '--vis-tooltip-backdrop-filter': 'none',
      '--vis-crosshair-circle-stroke-color': '#0000',
      '--vis-crosshair-line-stroke-width': cursor ? '1px' : '0px',
      '--vis-font-family': 'var(--font-sans)'
    }"
  >
    <slot :id="uniqueId" :config="config" />
    <ChartStyle :id="chartId" />
  </div>
</template>
