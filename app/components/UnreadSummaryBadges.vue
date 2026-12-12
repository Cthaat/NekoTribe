<script setup lang="ts">
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import AnimatedNumber from '@/components/motion/AnimatedNumber.vue';
import { useUnreadSummaryView } from '@/composables/useUnreadSummaryView';
import { unreadFields } from '@/services/unread-summary';

const view = useUnreadSummaryView();
const { t } = useAppLocale();
const app = useNuxtApp();
</script>

<template>
  <dl v-if="view.summary" :aria-label="t('unreadSummary.title')"
    class="flex flex-wrap gap-x-4 gap-y-2 px-4 py-3 text-xs">
    <div v-for="field in unreadFields" :key="field" class="flex items-center gap-1.5">
      <dt>{{ t('unreadSummary.' + field) }}</dt>
      <dd><Badge variant="secondary" class="rounded-full tabular-nums"><AnimatedNumber :value="view.summary[field]" /></Badge></dd>
    </div>
  </dl>
  <div v-else-if="view.stale" role="status" class="flex items-center gap-2 px-4 py-2 text-sm">
    {{ t('unreadSummary.stale') }}
    <Button size="sm" variant="ghost" @click="app.$refreshUnreadSummary?.()">{{ t('common.retry') }}</Button>
  </div>
</template>
