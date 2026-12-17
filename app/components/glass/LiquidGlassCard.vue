<!--
  液态玻璃卡片容器组件（LiquidGlassCard）：
  - 面向静态或半静态内容面板，禁用按钮级弹性形变（`swell=false`、`pull=false`），结合 `CARD_OPTICS` / `CARD_DARK_OPTICS` 提供柔和的卡片光学折射与暗色模式适配。
  - 通过 `--glass-card-tint` 与 `--glass-card-blur` 注入回退样式变量，并在宿主底层附加 `CARD_SHADOW` 氛围阴影层。
-->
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

// 非 WebGL 引擎路径下的卡片磨砂降级样式
const fallbackClasses: Record<GlassMaterial, string> = {
  clear:
    'border border-black/5 bg-white/85 text-neutral-900 backdrop-blur-md backdrop-saturate-150 dark:border-white/35 dark:bg-[#282828]/65 dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900',
  tinted: '',
};

// 调用方未自定义圆角类时默认采用 28px 卡片大圆角
const cornersClass = computed(() => {
  const cls = String(attrs.class ?? '');
  return /(^|\s)!?rounded-/.test(cls) ? '' : 'rounded-[28px]';
});

const cardClass = computed(() => [
  cornersClass.value,
  fallbackClasses[props.material],
  attrs.class,
]);

// 将 tint（裁剪至 0~1）与 blur（非负）暴露为 CSS 自定义属性，并与外部内联 style 合并
const cardStyle = computed(() => {
  const base =
    typeof attrs.style === 'object' && attrs.style !== null ? attrs.style : {};
  return {
    '--glass-card-tint': `${Math.min(1, Math.max(0, props.tint)) * 100}%`,
    '--glass-card-blur': `${Math.max(0, props.blur)}px`,
    ...base,
  };
});

// 过滤已单独合并的 class/style，避免重复绑定
const forwardedAttrs = computed(() => {
  const { class: _cls, style: _style, ...rest } = attrs;
  return rest;
});

// 合并卡片默认光学配置、外部自定义配置与暗色主题覆写：
// 若外部修改了非默认 tint（!== 0.85）或边框参数，则自动向下透传至 dark 分支并允许 optics.dark 最终覆盖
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
    <!-- 卡片底部氛围投影层（zIndex: -2 位于玻璃画布下方） -->
    <span
      aria-hidden="true"
      data-glass-shadow=""
      class="pointer-events-none absolute inset-0 rounded-[inherit]"
      :style="{ zIndex: -2, boxShadow: CARD_SHADOW }"
    />
    <slot />
  </component>
</template>
