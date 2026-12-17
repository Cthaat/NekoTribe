<!--
  液态玻璃表面预设门面组件（LiquidGlassSurface）：
  - 将语义化的 `preset`（`dock`/`island`/`popover`/`button`/`pill`）映射为对应的 CSS 降级类名与 `SURFACE_OPTICS` 光学预设。
  - 支持多态标签（`as`）、可选交互态（`interactive` 联动开启 `pressable`、`swell` 与 `pull`）以及局部覆盖 `tint`/`blur`。
-->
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

// 各语义预设对应的 CSS 液态玻璃基础样式类（同时承载非 WebGL 环境下的磨砂回退）
const presetClasses: Record<LiquidGlassPreset, string> = {
  dock: 'liquid-glass-dock',
  island: 'liquid-glass-island',
  popover: 'liquid-glass-popover',
  button: 'liquid-glass-button',
  pill: 'liquid-glass-active-pill',
};

// 从全局预设表读取当前表面对应的材质、默认染色度、模糊度与光学调优参数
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
