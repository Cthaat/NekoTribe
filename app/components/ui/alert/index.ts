// Alert 提示框组件族出口与 CVA 变体定义：集中导出组件并维护图标自适应网格布局及语义配色变体
import { cva, type VariantProps } from 'class-variance-authority'

export { default as Alert } from './Alert.vue'
export { default as AlertDescription } from './AlertDescription.vue'
export { default as AlertTitle } from './AlertTitle.vue'

// Alert 样式变体工厂：基础类通过 has-[>svg] 在无图标（0 宽首列）与有图标（图标列+内容列）间自适应切换
export const alertVariants = cva(
  'relative w-full rounded-lg border px-4 py-3 text-sm grid has-[>svg]:grid-cols-[calc(var(--spacing)*4)_1fr] grid-cols-[0_1fr] has-[>svg]:gap-x-3 gap-y-0.5 items-start [&>svg]:size-4 [&>svg]:translate-y-0.5 [&>svg]:text-current',
  {
    variants: {
      // 视觉语义变体：普通信息卡片 vs 错误/危险警示（同步着色图标与描述槽位）
      variant: {
        default: 'bg-card text-card-foreground',
        destructive:
          'text-destructive bg-card [&>svg]:text-current *:data-[slot=alert-description]:text-destructive/90',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

// 导出给 Alert.vue 使用的变体属性类型约束
export type AlertVariants = VariantProps<typeof alertVariants>
