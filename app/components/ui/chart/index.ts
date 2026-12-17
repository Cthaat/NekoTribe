/**
 * 图表（Chart）UI 原语入口与上下文定义。
 * 统一导出容器、图例、Tooltip 内容及组件转字符串工具，定义主题选择器映射与 ChartConfig 类型，
 * 并基于 Reka-UI createContext 建立图表上下文，同时重导出 Unovis 的十字准线与提示框组件。
 */
import type { Component, Ref } from 'vue';
import { createContext } from 'reka-ui';

export { default as ChartContainer } from './ChartContainer.vue';
export { default as ChartLegendContent } from './ChartLegendContent.vue';
export { default as ChartTooltipContent } from './ChartTooltipContent.vue';
export { componentToString } from './utils';

// 主题名称与 CSS 作用域前缀的映射表，供 ChartStyle 生成亮/暗色变量规则
export const THEMES = {
  light: '',
  dark: '.dark'
} as const;

// 图表系列配置类型：每个系列可定义标签与图标，且静态 color 与明暗 theme 互斥二选一
export type ChartConfig = {
  [k in string]: {
    label?: string | Component;
    icon?: string | Component;
  } & (
    | {
        color?: string;
        theme?: never;
      }
    | {
        color?: never;
        theme: Record<keyof typeof THEMES, string>;
      }
  );
};

// ChartContainer 向下游子组件透传的上下文数据结构
interface ChartContextProps {
  id: string;
  config: Ref<ChartConfig>;
}

// 创建类型安全的图表上下文注入与消费钩子（由 ChartContainer 提供，ChartStyle/ChartLegendContent 消费）
export const [useChart, provideChartContext] =
  createContext<ChartContextProps>('Chart');

// 重导出 Unovis 原生交互原语并统一命名空间
export {
  VisCrosshair as ChartCrosshair,
  VisTooltip as ChartTooltip
} from '@unovis/vue';
