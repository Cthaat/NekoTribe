<!--
  气泡弹窗定位锚点（PopoverAnchor），轻量封装 Reka UI `PopoverAnchor`。
  当弹出面板需要对齐到非触发按钮的其他参照元素时，将其包裹在 `PopoverAnchor` 内即可改变定位基准。
-->
<script setup lang="ts">
import type { PopoverAnchorProps } from 'reka-ui'
import { PopoverAnchor } from 'reka-ui'

// 直接透传 PopoverAnchor 原生属性（如 as、asChild）
const props = defineProps<PopoverAnchorProps>()
</script>

<template>
  <PopoverAnchor
    data-slot="popover-anchor"
    v-bind="props"
  >
    <slot />
  </PopoverAnchor>
</template>
