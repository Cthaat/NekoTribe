<!--
  对话框弹窗主体组件（基于 Reka-UI DialogPortal / DialogContent / DialogClose 封装）
  通过 DialogPortal 挂载遮罩层（DialogOverlay）与居中弹窗卡片，应用项目 Liquid Glass（liquid-glass-popover / glass-float）
  与视口自适应滚动约束，禁用默认属性继承以将 $attrs 精确透传到内部 DialogContent，并内置带 i18n 无障碍文案的右上角关闭按钮。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { X } from 'lucide-vue-next'
import {
  DialogClose,
  DialogContent,
  type DialogContentEmits,
  type DialogContentProps,
  DialogPortal,
  useForwardPropsEmits,
} from 'reka-ui'
import { cn } from '@/lib/utils'
import DialogOverlay from './DialogOverlay.vue'

// 禁用根部自动属性继承，确保外部透传的原生属性（如 aria-*、事件）显式绑定到 Teleport 内部的 DialogContent
defineOptions({ inheritAttrs: false })

const props = defineProps<DialogContentProps & { class?: HTMLAttributes['class'] }>()
const emits = defineEmits<DialogContentEmits>()

// 剥离外部 class 交由 cn 合并，其余受控属性与交互事件转发给底层 DialogContent
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
// 读取国际化翻译函数，为右上角关闭图标按钮提供屏幕阅读器可读的 sr-only 文案
const { t } = useAppLocale()
</script>

<template>
  <DialogPortal>
    <DialogOverlay />
    <DialogContent
      data-slot="dialog-content"
      v-bind="{ ...$attrs, ...forwarded }"
      :class="
        cn(
          'liquid-glass-popover text-popover-foreground glass-float fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-[calc(100vw-1rem)] translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto overscroll-contain rounded-[26px] border-0 p-4 duration-200 sm:max-h-[calc(100dvh-2rem)] sm:w-full sm:max-w-lg sm:p-6',
          props.class,
        )"
    >
      <slot />

      <DialogClose
        class="ring-offset-background focus:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-4 right-4 rounded-full p-1 opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
      >
        <X />
        <span class="sr-only">{{ t('common.close') }}</span>
      </DialogClose>
    </DialogContent>
  </DialogPortal>
</template>
