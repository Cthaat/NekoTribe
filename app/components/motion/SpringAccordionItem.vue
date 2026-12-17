<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ChevronDown } from 'lucide-vue-next';
import { useSpringPhysics } from '@/composables/useSpringPhysics';

const props = defineProps<{
  question: string;
  answer: string;
  open: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();

const { spring } = useSpringPhysics();
const contentRef = ref<HTMLElement | null>(null);
const progress = ref(props.open ? 1 : 0);
const measuredHeight = ref(0);
const isSettledOpen = ref(props.open);
let resizeObserver: ResizeObserver | null = null;

const spOpen = spring(props.open ? 1 : 0, (p) => {
  progress.value = p;
  if (props.open && Math.abs(1 - p) < 0.004) {
    isSettledOpen.value = true;
  } else {
    isSettledOpen.value = false;
  }
});

function measure() {
  if (contentRef.value) {
    measuredHeight.value = contentRef.value.scrollHeight;
  }
}

onMounted(() => {
  void nextTick(() => {
    measure();
    spOpen.snap(props.open ? 1 : 0);
    isSettledOpen.value = props.open;
  });
  if (typeof ResizeObserver !== 'undefined' && contentRef.value) {
    resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(contentRef.value);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

watch(
  () => props.open,
  (next) => {
    measure();
    isSettledOpen.value = false;
    spOpen.to(next ? 1 : 0);
  }
);

const panelHeight = () => {
  if (isSettledOpen.value && props.open) return 'auto';
  return `${Math.max(0, measuredHeight.value * Math.max(0, progress.value)).toFixed(2)}px`;
};

const clamped = () => Math.max(0, Math.min(1, progress.value));
</script>

<template>
  <div class="py-0">
    <button
      type="button"
      class="flex w-full cursor-pointer items-center justify-between gap-4 py-4 text-left text-sm font-medium text-foreground transition-colors duration-150 hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :aria-expanded="open"
      @click="emit('toggle')"
    >
      <span>{{ question }}</span>
      <ChevronDown
        class="size-4 shrink-0 text-muted-foreground will-change-transform"
        :style="{ transform: `rotate(${(clamped() * 180).toFixed(1)}deg)` }"
        aria-hidden="true"
      />
    </button>

    <div
      class="overflow-hidden will-change-[height]"
      :style="{ height: panelHeight() }"
    >
      <div
        ref="contentRef"
        class="max-w-2xl pb-5 text-sm leading-relaxed text-muted-foreground will-change-transform"
        :style="{
          opacity: clamped(),
          transform: `translate3d(0, ${((1 - clamped()) * -6).toFixed(2)}px, 0)`,
          filter: clamped() < 0.99 ? `blur(${((1 - clamped()) * 1.8).toFixed(2)}px)` : 'none'
        }"
      >
        {{ answer }}
      </div>
    </div>
  </div>
</template>
