<!--
  应用通用状态按钮（AppButton）：在基础 `ui/button` 之上封装 `loading` 布尔模式与 `idle/loading/success` 三态堆叠模式，
  提供加载自动禁用与无宽幅抖动的多层切换动画，并将未声明的原生属性透传至底层按钮。
-->
<script setup lang="ts">
import { computed, type HTMLAttributes } from 'vue';
import { Check, Loader2 } from 'lucide-vue-next';
import { Button, type ButtonVariants } from '@/components/ui/button';

/** 按钮外观与状态配置项，兼容传统 `loading` 布尔属性及三态 `state` 状态机 */
interface Props {
  variant?: ButtonVariants['variant'];
  size?: ButtonVariants['size'];
  loading?: boolean;
  loadingLabel?: string;
  state?: 'idle' | 'loading' | 'success';
  successLabel?: string;
  disabled?: boolean;
  class?: HTMLAttributes['class'];
}

const props = withDefaults(defineProps<Props>(), {
  loading: false,
  state: 'idle',
  disabled: false,
  variant: 'default',
  size: 'default'
});

// 显式非 idle 的 state 优先于旧版 loading 布尔标志
const effectiveState = computed<'idle' | 'loading' | 'success'>(() =>
  props.state !== 'idle' ? props.state : props.loading ? 'loading' : 'idle'
);

// 仅当存在状态文案或启用三态切换时使用多层叠放布局，避免各状态切换时按钮宽度跳动
const useStackedLayout = computed(() =>
  Boolean(props.loadingLabel || props.successLabel || props.state !== 'idle')
);
</script>

<template>
  <Button
    :variant="props.variant"
    :size="props.size"
    :class="props.class"
    :disabled="props.disabled || effectiveState === 'loading'"
    v-bind="$attrs"
  >
    <span v-if="useStackedLayout" class="stateful-btn-stack w-full">
      <span
        class="stateful-btn-layer"
        :data-active="effectiveState === 'idle' ? 'true' : 'false'"
        :aria-hidden="effectiveState !== 'idle'"
      >
        <slot />
      </span>
      <span
        class="stateful-btn-layer"
        :data-active="effectiveState === 'loading' ? 'true' : 'false'"
        :aria-hidden="effectiveState !== 'loading'"
      >
        <Loader2
          class="h-4 w-4 shrink-0 animate-spin"
          aria-hidden="true"
        />
        <span v-if="props.loadingLabel">{{ props.loadingLabel }}</span>
      </span>
      <span
        v-if="props.state === 'success' || props.successLabel"
        class="stateful-btn-layer"
        :data-active="effectiveState === 'success' ? 'true' : 'false'"
        :aria-hidden="effectiveState !== 'success'"
      >
        <Check
          class="h-4 w-4 shrink-0 text-emerald-500"
          aria-hidden="true"
        />
        <span v-if="props.successLabel">{{ props.successLabel }}</span>
      </span>
    </span>
    <template v-else>
      <Loader2
        v-if="props.loading"
        class="h-4 w-4 shrink-0 animate-spin"
        aria-hidden="true"
      />
      <slot />
    </template>
  </Button>
</template>
