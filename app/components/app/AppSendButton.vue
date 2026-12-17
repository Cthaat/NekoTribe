<!--
  专用发送按钮（AppSendButton）：用于发帖、评论与聊天输入栏等提交动作，
  关闭自动属性继承并显式将 `$attrs` 透传到底层 `Button`；支持纯图标圆形发送（`iconOnly`）与图文模式，并在加载态自动锁定禁用。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { Loader2, Send } from 'lucide-vue-next';
import { Button, type ButtonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// 关闭默认根属性继承，统一经模板 v-bind="$attrs" 精确转发给 ui/button
defineOptions({
  inheritAttrs: false
});

/** 发送按钮配置项：支持纯图标圆形态、加载态禁用及无障碍标签 */
interface Props {
  variant?: ButtonVariants['variant'];
  size?: ButtonVariants['size'];
  loading?: boolean;
  disabled?: boolean;
  iconOnly?: boolean;
  ariaLabel?: string;
  class?: HTMLAttributes['class'];
}

const props = withDefaults(defineProps<Props>(), {
  variant: 'default',
  size: 'default',
  loading: false,
  disabled: false,
  iconOnly: false,
  ariaLabel: 'Send'
});
</script>

<template>
  <Button
    v-bind="$attrs"
    :variant="props.variant"
    :size="props.iconOnly ? 'icon' : props.size"
    :disabled="props.disabled || props.loading"
    :aria-label="props.iconOnly ? props.ariaLabel : undefined"
    :class="
      cn(
        'shadow-none disabled:opacity-100 disabled:bg-secondary disabled:text-muted-foreground/85',
        'focus-visible:ring-ring/50 focus-visible:ring-[3px]',
        props.iconOnly
          ? 'size-11 rounded-full'
          : 'font-medium',
        props.class
      )
    "
  >
    <Loader2
      v-if="props.loading"
      class="size-4 animate-spin"
      aria-hidden="true"
    />
    <Send
      v-else-if="props.iconOnly"
      class="size-4"
      aria-hidden="true"
    />
    <span v-if="!props.iconOnly">
      <slot />
    </span>
  </Button>
</template>
