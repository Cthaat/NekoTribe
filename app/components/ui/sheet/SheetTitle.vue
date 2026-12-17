<!--
  Sheet 抽屉标题组件，基于 Reka-UI 的 DialogTitle 封装。
  自动绑定抽屉的 aria-labelledby 无障碍标题语义，并应用前景色半粗体默认样式。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { DialogTitle, type DialogTitleProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<DialogTitleProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后透传 as / asChild 等 DialogTitleProps
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <DialogTitle
    data-slot="sheet-title"
    :class="cn('text-foreground font-semibold', props.class)"
    v-bind="delegatedProps"
  >
    <slot />
  </DialogTitle>
</template>
