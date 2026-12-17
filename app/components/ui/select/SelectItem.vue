<!--
  下拉列表单个可选项（SelectItem），基于 Reka UI `SelectItem`、`SelectItemIndicator` 与 `SelectItemText` 封装。
  右侧预留绝对定位对勾指示区（选中时展示 `Check` 图标），默认插槽自动包裹在 `SelectItemText` 内，
  以便 Reka UI 将选中项纯文本正确回显至 `SelectValue` 触发器显示区。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Check } from 'lucide-vue-next'
import {
  SelectItem,
  SelectItemIndicator,
  type SelectItemProps,
  SelectItemText,
  useForwardProps,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收选项值 value、disabled、textValue 等 Reka UI 属性与外部样式类
const props = defineProps<SelectItemProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 并响应式转发剩余选项状态属性给底层 SelectItem
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <SelectItem
    data-slot="select-item"
    v-bind="forwardedProps"
    :class="
      cn(
        `focus:bg-accent focus:text-accent-foreground [&_svg:not([class*='text-'])]:text-muted-foreground relative flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2`,
        props.class,
      )
    "
  >
    <span class="absolute right-2 flex size-3.5 items-center justify-center">
      <SelectItemIndicator>
        <Check class="size-4" />
      </SelectItemIndicator>
    </span>

    <SelectItemText>
      <slot />
    </SelectItemText>
  </SelectItem>
</template>
