<script setup lang="ts">
import { Button } from '@/components/ui/button';
import { Moon, Sun } from 'lucide-vue-next';

const { t } = useAppLocale();
const { toggleThemeWithTransition } = useThemeTransition();
</script>

<template>
  <Button
    type="button"
    variant="ghost"
    size="icon"
    data-theme-toggle
    class="relative active:scale-90"
    :aria-label="t('preferences.theme.toggle')"
    :title="t('preferences.theme.toggle')"
    @click="toggleThemeWithTransition($event)"
  >
    <Moon
      data-theme-icon
      class="size-4 rotate-0 scale-100 transition-transform duration-[var(--dur-base)] ease-[var(--ease-emphasized)] dark:-rotate-90 dark:scale-0"
      aria-hidden="true"
    />
    <Sun
      data-theme-icon
      class="absolute size-4 rotate-90 scale-0 transition-transform duration-[var(--dur-base)] ease-[var(--ease-emphasized)] dark:rotate-0 dark:scale-100"
      aria-hidden="true"
    />
    <span class="sr-only">{{ t('preferences.theme.toggle') }}</span>
  </Button>
</template>
