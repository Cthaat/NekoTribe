<!--
  圆形液态玻璃图标按钮组件（LiquidGlassIconButton）：
  - 封装 `size-9` 圆形工具栏图标按钮，复用 `SURFACE_OPTICS.button` 统一光学预设，并启用 `swell` 膨胀与 `pull` 跟随拉扯微交互。
  - 通过 `z-10` 将图标插槽置于玻璃渲染画布之上，确保前景图标清晰锐利。
-->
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

// 统一引用按钮级液态玻璃光学预设，与全站玻璃表面视觉风格保持一致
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
