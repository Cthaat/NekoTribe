<!--
  图表悬浮提示卡片组件（ChartTooltipContent）
  通常配合 utils.ts 的 componentToString 作为 Unovis VisTooltip 的渲染模板使用；
  支持 dot/line/dashed 三种色标样式、单序列嵌套标题布局、自定义 labelFormatter 及等宽数字格式化展示。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { computed } from 'vue';
import type { ChartConfig } from '.';
import { cn } from '@/lib/utils';

const props = withDefaults(
  defineProps<{
    hideLabel?: boolean;
    hideIndicator?: boolean;
    indicator?: 'line' | 'dot' | 'dashed';
    nameKey?: string;
    labelKey?: string;
    labelFormatter?: (d: number | Date) => string;
    payload?: Record<string, any>;
    config?: ChartConfig;
    class?: HTMLAttributes['class'];
    color?: string;
    x?: number | Date;
  }>(),
  {
    payload: () => ({}),
    config: () => ({}),
    indicator: 'dot'
  }
);

// 将 Unovis 传入的原始数据点与 ChartConfig 对齐，过滤掉未在 config 中声明的辅助字段
const payload = computed(() =>
  Object.entries(props.payload)
    .map(([key, value]) => {
      const itemConfig = props.config[key];
      // 优先取配置色，未配置时回退至数据点自带的 fill 颜色
      const indicatorColor =
        props.config[key]?.color ?? props.payload.fill;

      return {
        key,
        value,
        itemConfig,
        indicatorColor
      };
    })
    .filter(item => item.itemConfig)
);

// 单条目且采用非圆点（line/dashed）色标时，将标题内嵌进条目左侧，使竖线色标跨两行对齐
const nestLabel = computed(
  () =>
    Object.keys(props.payload).length === 1 &&
    props.indicator !== 'dot'
);

// 解析提示框标题：支持隐藏、优先调用 labelFormatter(x)，否则按 labelKey 查配置/数据或回退为原始 x 值
const tooltipLabel = computed(() => {
  if (props.hideLabel) return null;
  if (props.labelFormatter && props.x !== undefined) {
    return props.labelFormatter(props.x);
  }
  return props.labelKey
    ? props.config[props.labelKey]?.label ||
        props.payload[props.labelKey]
    : props.x;
});
</script>

<template>
  <div
    :class="
      cn(
        'border-border/50 bg-background grid min-w-[8rem] items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs shadow-xl',
        props.class
      )
    "
  >
    <slot>
      <div v-if="!nestLabel && tooltipLabel" class="font-medium">
        {{ tooltipLabel }}
      </div>
      <div class="grid gap-1.5">
        <div
          v-for="{
            value,
            itemConfig,
            indicatorColor,
            key
          } in payload"
          :key="key"
          :class="
            cn(
              '[&>svg]:text-muted-foreground flex w-full flex-wrap items-stretch gap-2 [&>svg]:h-2.5 [&>svg]:w-2.5',
              indicator === 'dot' && 'items-center'
            )
          "
        >
          <component :is="itemConfig.icon" v-if="itemConfig?.icon" />
          <template v-else-if="!hideIndicator">
            <div
              :class="
                cn(
                  'shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg)',
                  {
                    'h-2.5 w-2.5': indicator === 'dot',
                    'w-1': indicator === 'line',
                    'w-0 border-[1.5px] border-dashed bg-transparent':
                      indicator === 'dashed',
                    'my-0.5': nestLabel && indicator === 'dashed'
                  }
                )
              "
              :style="{
                '--color-bg': indicatorColor,
                '--color-border': indicatorColor
              }"
            />
          </template>

          <div
            :class="
              cn(
                'flex flex-1 justify-between leading-none',
                nestLabel ? 'items-end' : 'items-center'
              )
            "
          >
            <div class="grid gap-1.5">
              <div v-if="nestLabel" class="font-medium">
                {{ tooltipLabel }}
              </div>
              <span class="text-muted-foreground">
                {{ itemConfig?.label || value }}
              </span>
            </div>
            <span
              v-if="value"
              class="text-foreground font-mono font-medium tabular-nums"
            >
              {{ value.toLocaleString() }}
            </span>
          </div>
        </div>
      </div>
    </slot>
  </div>
</template>
