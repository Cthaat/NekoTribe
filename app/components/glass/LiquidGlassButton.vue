<script setup lang="ts">
import { computed, useAttrs, type Component } from 'vue';
import type { GlassTempo } from '@/lib/liquid-glass/engine';
import type { GlassMaterial, GlassOptics } from '@/lib/liquid-glass/constants';
import LiquidGlassLayer from '@/components/glass/LiquidGlassLayer.vue';

defineOptions({ inheritAttrs: false });

export type LiquidGlassButtonSize = 'sm' | 'md' | 'lg' | 'xl';

const props = withDefaults(
  defineProps<{
    as?: string | Component;
    material?: GlassMaterial;
    size?: LiquidGlassButtonSize;
    tint?: number;
    blur?: number;
    pull?: boolean;
    disabled?: boolean;
    type?: 'button' | 'submit' | 'reset';
    tempo?: GlassTempo;
    optics?: GlassOptics;
  }>(),
  {
    as: 'button',
    material: 'clear',
    size: 'md',
    tint: undefined,
    blur: 0,
    pull: true,
    disabled: false,
    type: 'button',
    tempo: undefined,
    optics: undefined,
  }
);

const attrs = useAttrs();

const sizeClasses: Record<LiquidGlassButtonSize, string> = {
  sm: 'h-8 gap-1.5 px-4 text-[13px] [&_svg]:size-3.5',
  md: 'h-10 gap-2 px-5 text-sm [&_svg]:size-4',
  lg: 'h-12 gap-2 px-6 text-[15px] [&_svg]:size-[18px]',
  xl: 'h-16 gap-2.5 px-8 text-lg [&_svg]:size-5',
};

const fallbackClasses: Record<GlassMaterial, string> = {
  clear:
    'border border-black/10 bg-white/60 text-neutral-900 shadow-sm backdrop-blur-md dark:border-white/15 dark:bg-white/10 dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900',
  tinted: '',
};

const cornersClass = computed(() => {
  const cls = String(attrs.class ?? '');
  return /(^|\s)!?rounded-/.test(cls) ? '' : 'rounded-full';
});

const buttonClass = computed(() => [
  'relative inline-flex shrink-0 cursor-pointer items-center justify-center font-semibold whitespace-nowrap select-none outline-none transition-[color,opacity,transform] focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 [&_svg]:shrink-0',
  cornersClass.value,
  sizeClasses[props.size],
  fallbackClasses[props.material],
  attrs.class,
]);

const forwardedAttrs = computed(() => {
  const { class: _cls, ...rest } = attrs;
  return rest;
});

const layerOptics = computed<GlassOptics>(() => ({
  cursorLight: true,
  ...props.optics,
}));
</script>

<template>
  <component
    :is="as"
    v-bind="forwardedAttrs"
    data-glass-host=""
    :data-glass-tempo="tempo"
    :type="as === 'button' ? type : undefined"
    :disabled="as === 'button' ? disabled : undefined"
    :aria-disabled="as !== 'button' && disabled ? 'true' : undefined"
    :class="buttonClass"
  >
    <LiquidGlassLayer
      :material="material"
      :tint="tint"
      :blur="blur"
      :pull="pull"
      :disabled="disabled"
      :optics="layerOptics"
    />
    <slot />
  </component>
</template>
