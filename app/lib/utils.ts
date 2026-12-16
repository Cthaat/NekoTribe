/**
 * Tailwind CSS 类名拼接与冲突合并工具。
 * 供 Nuxt UI 与自定义组件在动态组合样式类时调用，避免条件分支与同类 utility 覆盖冲突。
 */
import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

/**
 * 将任意形态的类名输入（字符串、数组、条件对象等）规范化后执行 Tailwind 语义去重合并；
 * 当多个原子类作用于同一 CSS 属性时，后传入的类名优先生效。
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
