<script setup lang="ts">
import { computed } from 'vue';
import { ArrowUp } from 'lucide-vue-next';
import LiquidGlassButton from '@/components/glass/LiquidGlassButton.vue';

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
      class="pointer-events-none fixed inset-x-0 top-[68px] z-30 flex justify-center md:top-4 md:pl-[72px] lg:pl-[220px]"
    >
      <LiquidGlassButton
        material="tinted"
        size="sm"
        class="pointer-events-auto bg-primary text-primary-foreground shadow-lg"
        @click="emit('click')"
      >
        <span class="relative z-10 inline-flex items-center gap-1.5">
          <ArrowUp class="size-3.5 shrink-0" />
          <span>{{ displayText }}</span>
        </span>
      </LiquidGlassButton>
    </div>
  </Transition>
</template>
