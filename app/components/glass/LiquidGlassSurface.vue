<script setup lang="ts">
import { computed, type Component } from 'vue';
import {
  SURFACE_OPTICS,
  type LiquidGlassPreset,
} from '@/lib/liquid-glass/constants';
import LiquidGlassLayer from '@/components/glass/LiquidGlassLayer.vue';

const props = withDefaults(
  defineProps<{
    as?: string | Component;
    preset?: LiquidGlassPreset;
    interactive?: boolean;
    live?: boolean;
    tint?: number;
    blur?: number;
    disabled?: boolean;
  }>(),
  {
    as: 'div',
    preset: 'island',
    interactive: false,
    live: false,
    tint: undefined,
    blur: undefined,
    disabled: false,
  }
);

const presetClasses: Record<LiquidGlassPreset, string> = {
  dock: 'liquid-glass-dock',
  island: 'liquid-glass-island',
  popover: 'liquid-glass-popover',
  button: 'liquid-glass-button',
  pill: 'liquid-glass-active-pill',
};

const cfg = computed(() => SURFACE_OPTICS[props.preset]);

const surfaceClass = computed(() => [
  presetClasses[props.preset],
  props.interactive ? 'pressable' : '',
]);
</script>

<template>
  <component :is="as" data-glass-host="" :class="surfaceClass">
    <LiquidGlassLayer
      :material="cfg.material"
      :tint="tint ?? cfg.tint"
      :blur="blur ?? cfg.blur"
      :optics="cfg.optics"
      :swell="interactive"
      :pull="interactive"
      :live="live"
      :disabled="disabled"
    />
    <slot />
  </component>
</template>
