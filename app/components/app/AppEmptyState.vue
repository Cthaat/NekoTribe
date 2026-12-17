<script setup lang="ts">
import type { Component, HTMLAttributes } from 'vue';
import { Inbox } from 'lucide-vue-next';
import { cn } from '@/lib/utils';

interface Props {
  title: string;
  description?: string;
  icon?: Component;
  compact?: boolean;
  class?: HTMLAttributes['class'];
}

const props = defineProps<Props>();
</script>

<template>
  <div
    :class="cn(
      'flex w-full flex-col items-center justify-center text-center',
      props.compact ? 'px-4 py-8' : 'px-6 py-14 sm:py-16',
      props.class
    )"
  >
    <div
      :class="cn(
        'flex items-center justify-center rounded-xl border border-border/70 bg-muted/45 text-muted-foreground',
        props.compact ? 'mb-2.5 size-10' : 'mb-3.5 size-11'
      )"
      aria-hidden="true"
    >
      <component
        :is="props.icon || Inbox"
        :class="props.compact ? 'size-4' : 'size-5'"
        :stroke-width="1.75"
      />
    </div>
    <h3
      :class="cn(
        'font-medium tracking-tight text-foreground',
        props.compact ? 'text-sm' : 'text-[15px]'
      )"
    >
      {{ props.title }}
    </h3>
    <p
      v-if="props.description"
      class="mt-1 max-w-xs text-xs leading-relaxed text-muted-foreground sm:text-[13px]"
    >
      {{ props.description }}
    </p>
    <div v-if="$slots.default" class="mt-4 flex flex-wrap items-center justify-center gap-2">
      <slot />
    </div>
  </div>
</template>
