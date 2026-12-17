// Badge 徽章组件出口与 CVA 变体定义：提供 default / secondary / destructive / outline 四类视觉语义
import { cva, type VariantProps } from 'class-variance-authority'

export { default as Badge } from './Badge.vue'

// 徽章样式变体工厂：内置焦点环与 aria-invalid 错误态样式，并针对链接化渲染（[a&]:hover）附加按需悬停态
export const badgeVariants = cva(
  'inline-flex items-center justify-center rounded-md border px-2 py-0.5 text-xs font-medium w-fit whitespace-nowrap shrink-0 [&>svg]:size-3 gap-1 [&>svg]:pointer-events-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive transition-[color,box-shadow] overflow-hidden',
  {
    variants: {
      // 四种语义配色变体：主色、次色、警示、线框
      variant: {
        default:
          'border-transparent bg-primary text-primary-foreground [a&]:hover:bg-primary/90',
        secondary:
          'border-transparent bg-secondary text-secondary-foreground [a&]:hover:bg-secondary/90',
        destructive:
         'border-transparent bg-destructive text-white [a&]:hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60',
        outline:
          'text-foreground [a&]:hover:bg-accent [a&]:hover:text-accent-foreground',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)
// 导出变体属性类型供 Badge.vue 声明 variant prop
export type BadgeVariants = VariantProps<typeof badgeVariants>
