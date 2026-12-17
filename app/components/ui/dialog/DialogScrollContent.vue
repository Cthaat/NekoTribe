<!--
  可滚动长内容对话框容器组件（基于 Reka-UI DialogPortal / DialogOverlay / DialogContent 封装）
  将 DialogContent 嵌套于可纵向滚动的全屏遮罩内以承载超长弹窗表单；
  在 pointer-down-outside 回调中检测点击坐标是否落在宿主滚动条区域（offsetX > clientWidth 或 offsetY > clientHeight），
  若是则调用 preventDefault 防止拖动滚动条误触关闭弹窗，并内置 i18n 无障碍关闭按钮。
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
  DialogOverlay,
  DialogPortal,
  useForwardPropsEmits,
} from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<DialogContentProps & { class?: HTMLAttributes['class'] }>()
const emits = defineEmits<DialogContentEmits>()

// 剥离外部 class 交由 cn 合并，并将受控属性与交互事件转发至内部 DialogContent
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
// 获取国际化翻译方法，为关闭按钮提供 sr-only 无障碍标签
const { t } = useAppLocale()
</script>

<template>
  <DialogPortal>
    <DialogOverlay
      class="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-black/80  data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
    >
      <DialogContent
        :class="
          cn(
            'relative z-50 my-2 grid max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-[calc(100vw-1rem)] gap-4 overflow-y-auto overscroll-contain border border-border bg-background p-4 shadow-lg duration-200 sm:my-8 sm:w-full sm:max-w-lg sm:rounded-lg sm:p-6 md:w-full',
            props.class,
          )
        "
        v-bind="forwarded"
        @pointer-down-outside="(event) => {
          const originalEvent = event.detail.originalEvent;
          const target = originalEvent.target as HTMLElement;
          if (originalEvent.offsetX > target.clientWidth || originalEvent.offsetY > target.clientHeight) {
            event.preventDefault();
          }
        }"
      >
        <slot />

        <DialogClose
          class="absolute top-4 right-4 p-0.5 transition-colors rounded-md hover:bg-secondary"
        >
          <X class="w-4 h-4" />
          <span class="sr-only">{{ t('common.close') }}</span>
        </DialogClose>
      </DialogContent>
    </DialogOverlay>
  </DialogPortal>
</template>
