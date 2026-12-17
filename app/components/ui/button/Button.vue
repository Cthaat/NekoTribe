<!--
  通用触感按钮组件（Button）：基于 Reka UI Primitive 与 CVA buttonVariants 封装，默认渲染为原生 <button>。
  多态与交互：支持通过 as / asChild 渲染为 NuxtLink 或其他交互元素，样式层内置 NekoTribe 的 .pressable 按压触感反馈、
  六种语义变体（default/destructive/outline/secondary/ghost/link）及四种尺寸（含圆形 icon 按钮）。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { Primitive, type PrimitiveProps } from 'reka-ui';
import { cn } from '@/lib/utils';
import { type ButtonVariants, buttonVariants } from '.';

// 继承 Reka UI PrimitiveProps（as / asChild），并补充 CVA 视觉变体、尺寸及自定义 class
interface Props extends PrimitiveProps {
  variant?: ButtonVariants['variant'];
  size?: ButtonVariants['size'];
  class?: HTMLAttributes['class'];
}

// 默认以语义化 <button> 渲染，避免在表单或无障碍场景下退化为非交互元素
const props = withDefaults(defineProps<Props>(), {
  as: 'button'
});
</script>

<template>
  <Primitive
    data-slot="button"
    :as="as"
    :as-child="asChild"
    :class="
      cn(buttonVariants({ variant, size }), props.class)
    "
  >
    <slot />
  </Primitive>
</template>
