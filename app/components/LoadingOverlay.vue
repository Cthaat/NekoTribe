<script setup lang="ts">
import { Loader2 } from 'lucide-vue-next';

defineProps<{
  text?: string;
  variant?: 'overlay' | 'inline';
}>();

const { t } = useAppLocale();
</script>

<template>
  <div
    :class="
      variant === 'inline'
        ? 'flex items-center justify-center py-8'
        : 'fixed inset-0 z-50 flex items-center justify-center bg-background/70 backdrop-blur-md transition-opacity duration-[var(--dur-fast)]'
    "
    role="status"
    aria-live="polite"
  >
    <div
      class="flex flex-col items-center gap-3 rounded-xl border border-border/80 bg-card/95 px-7 py-5 shadow-[var(--elevated-surface-shadow)]"
    >
      <Loader2 class="h-6 w-6 motion-safe:animate-spin text-foreground" aria-hidden="true" />
      <p class="text-sm font-medium text-foreground">
        {{ text || t('common.processing') }}
      </p>
    </div>
  </div>
</template>
