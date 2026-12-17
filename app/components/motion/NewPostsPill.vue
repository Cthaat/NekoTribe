<script setup lang="ts">
import { computed } from 'vue';
import { ArrowUp } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';

const props = withDefaults(
  defineProps<{
    visible: boolean;
    count?: number;
    label?: string;
  }>(),
  {
    count: 0,
    label: undefined
  }
);

const emit = defineEmits<{
  (e: 'click'): void;
}>();

const { t } = useAppLocale();

const displayText = computed(() => {
  if (props.label) return props.label;
  if (props.count > 0) return t('motion.newPostsCount', { count: props.count });
  return t('motion.backToTop');
});
</script>

<template>
  <Transition name="pill-spring">
    <div
      v-if="visible"
      class="pointer-events-none fixed inset-x-0 top-16 z-30 flex justify-center md:pl-16"
    >
      <Button
        type="button"
        size="sm"
        class="pointer-events-auto rounded-full shadow-md"
        @click="emit('click')"
      >
        <ArrowUp class="size-3.5 shrink-0" />
        <span>{{ displayText }}</span>
      </Button>
    </div>
  </Transition>
</template>
