<script setup lang="ts">
import { computed, type Component, type HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

type SurfacePreset = 'dock' | 'island' | 'popover' | 'button' | 'pill';

const props = withDefaults(
  defineProps<{
    as?: string | Component;
    preset?: SurfacePreset;
    interactive?: boolean;
    live?: boolean;
    tint?: number;
    blur?: number;
    disabled?: boolean;
    class?: HTMLAttributes['class'];
  }>(),
  {
    as: 'div',
    preset: 'island',
    interactive: false,
    live: false,
    tint: undefined,
    blur: undefined,
    disabled: false,
    class: undefined
  }
);

const presetClasses: Record<SurfacePreset, string> = {
  dock: 'rounded-xl border bg-background/95 text-foreground shadow-sm backdrop-blur-sm',
  island: 'rounded-xl border bg-card text-card-foreground shadow-xs',
  popover: 'rounded-lg border bg-popover text-popover-foreground shadow-md',
  button: 'rounded-md border border-input bg-background text-foreground shadow-xs hover:bg-accent hover:text-accent-foreground',
  pill: 'rounded-full border bg-muted text-foreground shadow-xs'
};

const surfaceClass = computed(() =>
  cn(
    presetClasses[props.preset],
    props.interactive && !props.disabled ? 'cursor-pointer transition-colors active:scale-[0.98]' : '',
    props.class
  )
);
</script>

<template>
  <component :is="as" :class="surfaceClass">
    <slot />
  </component>
</template>
