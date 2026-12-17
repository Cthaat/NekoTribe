<!--
  统一用户头像组件（UserAvatar）：支持 `xs`~`xl` 五档尺寸，自动过滤默认占位头像 URL 并处理图片加载错误；
  无有效图片时按 `seed` 或显示名/用户名哈希稳定映射到固定的低饱和度色板，优先展示首字（支持 Unicode 字符），无文本时兜底猫爪图标。
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { PawPrint } from 'lucide-vue-next';

const props = withDefaults(
  defineProps<{
    src?: string | null;
    name?: string | null;
    username?: string | null;
    seed?: number | string | null;
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  }>(),
  {
    src: '',
    name: '',
    username: '',
    seed: null,
    size: 'md'
  }
);

// 图片加载失败标记；当外部切换 src 时重置，重新尝试加载新头像
const imgFailed = ref(false);

watch(() => props.src, () => {
  imgFailed.value = false;
});

// 按预设尺寸映射容器宽高与占位文字字号
const sizeClass = computed(() => {
  switch (props.size) {
    case 'xs':
      return 'size-6 text-[10px]';
    case 'sm':
      return 'size-8 text-xs';
    case 'md':
      return 'size-10 text-sm';
    case 'lg':
      return 'size-14 text-lg';
    case 'xl':
      return 'size-24 text-3xl';
  }
});

// 过滤空地址、内置 shadcn 默认图及 default-avatar 占位图，仅展示真实用户头像
const hasImage = computed(() => {
  const s = (props.src || '').trim();
  return (
    s.length > 0 &&
    !s.endsWith('/avatars/shadcn.jpg') &&
    !/\/default-avatar\.(png|jpe?g|webp|svg|gif)(\?.*)?$/i.test(s) &&
    !imgFailed.value
  );
});

const displaySource = computed(() => (props.name || props.username || '').trim());

// 去除前导 `@` 后用 Array.from 取首个完整 Unicode 码点，避免代理对（如 Emoji）被截断
const initial = computed(() => {
  const raw = displaySource.value.replace(/^@/, '');
  if (!raw) return '';
  return Array.from(raw)[0]?.toUpperCase() ?? '';
});

// 无头像时的确定性背景色板
const TONE_CLASSES = [
  'bg-secondary text-foreground/80',
  'bg-[color-mix(in_srgb,var(--secondary)_88%,var(--primary)_12%)] text-foreground/85',
  'bg-accent text-foreground/80',
  'bg-[color-mix(in_srgb,var(--secondary)_92%,var(--foreground)_8%)] text-foreground/80'
] as const;

/** 根据正数 seed（如 userId）或名称多项式哈希为同一用户分配稳定的占位底色 */
const toneClass = computed(() => {
  let idx = 0;
  const numericSeed = Number(props.seed);
  if (Number.isFinite(numericSeed) && numericSeed > 0) {
    idx = Math.abs(Math.trunc(numericSeed)) % TONE_CLASSES.length;
  } else if (displaySource.value) {
    let hash = 0;
    for (let i = 0; i < displaySource.value.length; i++) {
      hash = (hash * 31 + displaySource.value.charCodeAt(i)) & 0x7fffffff;
    }
    idx = hash % TONE_CLASSES.length;
  }
  return TONE_CLASSES[idx]!;
});
</script>

<template>
  <span
    :class="[sizeClass, !hasImage ? toneClass : '']"
    class="relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full select-none"
  >
    <img
      v-if="hasImage"
      :src="props.src!"
      :alt="props.name || props.username || 'avatar'"
      class="size-full object-cover"
      @error="imgFailed = true"
    />
    <span v-else-if="initial" class="font-semibold leading-none">
      {{ initial }}
    </span>
    <PawPrint v-else class="size-1/2 opacity-60" aria-hidden="true" />
  </span>
</template>
