// Button 按钮组件出口与 CVA 变体定义：整合 NekoTribe 触感按压类（pressable）、圆角规范及明暗主题交互状态
import { cva, type VariantProps } from 'class-variance-authority'

export { default as Button } from './Button.vue'

// 按钮样式变体工厂：基础类启用 .pressable 按压缩放微动效、rounded-xl 圆角、焦点环与 aria-invalid 警示边框，
// 并仅对未显式指定 size-* 的子级 svg 应用默认 size-4 尺寸
export const buttonVariants = cva(
  'pressable inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl text-sm font-medium disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*=\'size-\'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive',
  {
    variants: {
      // 视觉语义变体：覆盖主操作、危险操作、线框、次级、幽灵与纯文本链接（link 显式复位 active:scale-100 避免文字链接缩放抖动）
      variant: {
        default:
          'bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80',
        destructive:
          'bg-destructive text-white hover:bg-destructive/90 active:bg-destructive/80 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60 dark:active:bg-destructive/75',
        outline:
          'border bg-background hover:bg-accent hover:text-accent-foreground active:bg-accent/80 dark:bg-input/30 dark:border-input dark:hover:bg-accent/60 dark:active:bg-accent',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-accent active:bg-accent/80',
        ghost:
          'hover:bg-accent hover:text-accent-foreground active:bg-accent/80 dark:hover:bg-accent/60 dark:active:bg-accent',
        link: 'text-primary underline-offset-4 hover:underline active:scale-100 active:opacity-75',
      },
      // 尺寸变体：含直接子级 svg 时通过 has-[>svg] 自动收紧水平内边距；icon 变体固定为正圆形触控按钮
      size: {
        default: 'h-9 px-4 py-2 has-[>svg]:px-3',
        sm: 'h-8 rounded-lg gap-1.5 px-3 has-[>svg]:px-2.5',
        lg: 'h-10 px-6 has-[>svg]:px-4',
        icon: 'size-9 rounded-full',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

// 导出按钮变体与尺寸联合类型供 Button.vue 及其他复用按钮样式的组件（如 Calendar 导航按钮）使用
export type ButtonVariants = VariantProps<typeof buttonVariants>
