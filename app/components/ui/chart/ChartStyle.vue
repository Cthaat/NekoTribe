<!--
  图表主题 CSS 变量动态注入组件（ChartStyle）
  读取 ChartContext 中的系列配色配置，利用 Reka-UI Primitive(as="style") 生成按 data-chart ID 隔离的
  内联 <style> 规则，为 light/dark 主题自动产出 --color-<key> 自定义属性。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { computed } from 'vue';
import { Primitive } from 'reka-ui';
import { THEMES, useChart } from '.';

defineProps<{
  id?: HTMLAttributes['id'];
}>();

// 从上级 ChartContainer 获取图表配置
const { config } = useChart();

// 仅筛选声明了静态 color 或明暗 theme 映射的系列，避免输出空样式块
const colorConfig = computed(() =>
  Object.entries(config.value).filter(
    ([, itemConfig]) => itemConfig.theme || itemConfig.color
  )
);
</script>

<template>
  <Primitive v-if="colorConfig.length" as="style">
    {{
      Object.entries(THEMES)
        .map(
          ([theme, prefix]) => `
${prefix} [data-chart=${id}] {
${colorConfig
  .map(([key, itemConfig]) => {
    const color =
      itemConfig.theme?.[theme as keyof typeof itemConfig.theme] ||
      itemConfig.color;
    return color ? `  --color-${key}: ${color};` : null;
  })
  .join('\n')}
}
`
        )
        .join('\n')
    }}
  </Primitive>
</template>
