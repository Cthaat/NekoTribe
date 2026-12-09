<script setup lang="ts">
import { computed, useAttrs, type Component } from 'vue';
import {
  CARD_DARK_OPTICS,
  CARD_OPTICS,
  CARD_SHADOW,
  type GlassMaterial,
  type GlassOptics,
} from '@/lib/liquid-glass/constants';
import LiquidGlassLayer from '@/components/glass/LiquidGlassLayer.vue';

defineOptions({ inheritAttrs: false });

const props = withDefaults(
  defineProps<{
    as?: string | Component;
    material?: GlassMaterial;
    tint?: number;
    blur?: number;
    live?: boolean;
    disabled?: boolean;
    optics?: GlassOptics;
  }>(),
  {
    as: 'div',
    material: 'clear',
    tint: 0.85,
    blur: 3,
    live: false,
    disabled: false,
    optics: undefined,
  }
);

const attrs = useAttrs();

const fallbackClasses: Record<GlassMaterial, string> = {
  clear:
    'border border-black/5 bg-white/85 text-neutral-900 backdrop-blur-md backdrop-saturate-150 dark:border-white/35 dark:bg-[#282828]/65 dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900',
  tinted: '',
};

const cornersClass = computed(() => {
  const cls = String(attrs.class ?? '');
  return /(^|\s)!?rounded-/.test(cls) ? '' : 'rounded-[28px]';
});

const cardClass = computed(() => [
  cornersClass.value,
  fallbackClasses[props.material],
  attrs.class,
]);

const cardStyle = computed(() => {
  const base =
    typeof attrs.style === 'object' && attrs.style !== null ? attrs.style : {};
  return {
    '--glass-card-tint': `${Math.min(1, Math.max(0, props.tint)) * 100}%`,
    '--glass-card-blur': `${Math.max(0, props.blur)}px`,
    ...base,
  };
});

const forwardedAttrs = computed(() => {
  const { class: _cls, style: _style, ...rest } = attrs;
  return rest;
});

const mergedOptics = computed<GlassOptics>(() => ({
  ...CARD_OPTICS,
  ...props.optics,
  dark: {
    tintColor: CARD_DARK_OPTICS.tintColor,
    tint: props.tint !== 0.85 ? props.tint : CARD_DARK_OPTICS.tint,
    borderColor: props.optics?.borderColor ?? CARD_DARK_OPTICS.borderColor,
    borderAlpha: props.optics?.borderAlpha ?? CARD_DARK_OPTICS.borderAlpha,
    outlineColor: props.optics?.outlineColor ?? CARD_DARK_OPTICS.outlineColor,
    outlineAlpha: props.optics?.outlineAlpha ?? CARD_DARK_OPTICS.outlineAlpha,
    ...props.optics?.dark,
  },
}));
</script>

<template>
  <component
    :is="as"
    v-bind="forwardedAttrs"
    data-glass-host=""
    :class="cardClass"
    :style="cardStyle"
  >
    <LiquidGlassLayer
      :material="material"
      :tint="tint"
      :blur="blur"
      :live="live"
      :disabled="disabled"
      :swell="false"
      :pull="false"
      :optics="mergedOptics"
    />
    <span
      aria-hidden="true"
      data-glass-shadow=""
      class="pointer-events-none absolute inset-0 rounded-[inherit]"
      :style="{ zIndex: -2, boxShadow: CARD_SHADOW }"
    />
    <slot />
  </component>
</template>
