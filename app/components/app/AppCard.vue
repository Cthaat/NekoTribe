<!--
  应用通用卡片容器（AppCard）：对 `ui/card` 原语进行轻量化语义包装，
  当传入 `title`/`description` 或自定义 `#header` 插槽时自动渲染 `CardHeader`，并通过 `contentClass` 精细控制内容区内边距与布局。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card';

/** 卡片标题、副标题及外层/内容区样式配置 */
interface Props {
  title?: string;
  description?: string;
  class?: HTMLAttributes['class'];
  contentClass?: HTMLAttributes['class'];
}

const props = defineProps<Props>();
</script>

<template>
  <Card :class="props.class">
    <CardHeader
      v-if="props.title || props.description || $slots.header"
      class="gap-1.5"
    >
      <slot name="header">
        <CardTitle v-if="props.title">
          {{ props.title }}
        </CardTitle>
        <CardDescription v-if="props.description">
          {{ props.description }}
        </CardDescription>
      </slot>
    </CardHeader>
    <CardContent :class="props.contentClass">
      <slot />
    </CardContent>
  </Card>
</template>
