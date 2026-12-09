<script setup lang="ts">
import { SURFACE_OPTICS } from '@/lib/liquid-glass/constants';
import LiquidGlassLayer from '@/components/glass/LiquidGlassLayer.vue';

withDefaults(
  defineProps<{
    type?: 'button' | 'submit' | 'reset';
    disabled?: boolean;
    ariaLabel?: string;
    title?: string;
  }>(),
  {
    type: 'button',
    disabled: false,
    ariaLabel: undefined,
    title: undefined,
  }
);

const surfaceCfg = SURFACE_OPTICS.button;
</script>

<template>
  <button
    data-glass-host=""
    :type="type"
    :disabled="disabled"
    :aria-label="ariaLabel"
    :title="title"
    class="rounded-full liquid-glass-button pressable relative inline-flex size-9 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
  >
    <LiquidGlassLayer
      :material="surfaceCfg.material"
      :tint="surfaceCfg.tint"
      :blur="surfaceCfg.blur"
      :optics="surfaceCfg.optics"
      :disabled="disabled"
      swell
      pull
    />
    <span class="relative z-10 inline-flex items-center justify-center">
      <slot />
    </span>
  </button>
</template>
