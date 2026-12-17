<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useSpringPhysics } from '@/composables/useSpringPhysics';

export interface SegmentedOption {
  value: string;
  label: string;
}

const props = defineProps<{
  modelValue: string;
  options: SegmentedOption[];
  ariaLabel?: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const { spring } = useSpringPhysics();
const trackRef = ref<HTMLElement | null>(null);
const buttonRefs = ref<HTMLElement[]>([]);
const thumbX = ref(4);
const thumbW = ref(0);
const thumbReady = ref(false);

const spX = spring(4, (v) => {
  thumbX.value = v;
});
const spW = spring(0, (v) => {
  thumbW.value = v;
});

let resizeObserver: ResizeObserver | null = null;

function setButtonRef(el: unknown, index: number) {
  if (el instanceof HTMLElement) {
    buttonRefs.value[index] = el;
  }
}

function measureAndMove(instant = false) {
  const index = Math.max(
    0,
    props.options.findIndex((o) => o.value === props.modelValue)
  );
  const btn = buttonRefs.value[index];
  if (!btn) return;
  const x = btn.offsetLeft;
  const w = btn.offsetWidth;
  if (w <= 0) return;

  if (instant || !thumbReady.value) {
    spX.snap(x);
    spW.snap(w);
    thumbReady.value = true;
  } else {
    spX.to(x);
    spW.to(w);
  }
}

function selectOption(value: string) {
  if (value === props.modelValue) return;
  emit('update:modelValue', value);
}

onMounted(() => {
  void nextTick(() => measureAndMove(true));
  if (typeof ResizeObserver !== 'undefined' && trackRef.value) {
    resizeObserver = new ResizeObserver(() => measureAndMove(true));
    resizeObserver.observe(trackRef.value);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

watch(
  () => props.modelValue,
  () => {
    void nextTick(() => measureAndMove(false));
  }
);

watch(
  () => props.options.map((o) => `${o.value}:${o.label}`).join('|'),
  () => {
    void nextTick(() => measureAndMove(true));
  }
);
</script>

<template>
  <div
    ref="trackRef"
    role="tablist"
    :aria-label="ariaLabel"
    class="relative inline-grid max-w-full grid-flow-col auto-cols-max items-center rounded-full border border-border bg-muted/65 p-1"
  >
    <div
      v-show="thumbReady"
      aria-hidden="true"
      class="pointer-events-none absolute top-1 bottom-1 left-0 rounded-full border border-border/80 bg-background shadow-2xs will-change-transform"
      :style="{
        width: `${thumbW}px`,
        transform: `translate3d(${thumbX}px, 0, 0)`
      }"
    />
    <button
      v-for="(option, index) in options"
      :key="option.value"
      :ref="(el) => setButtonRef(el, index)"
      type="button"
      role="tab"
      :aria-selected="option.value === modelValue"
      class="relative z-10 cursor-pointer select-none whitespace-nowrap rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :class="option.value === modelValue ? 'text-foreground' : 'text-muted-foreground hover:text-foreground/85'"
      @click="selectOption(option.value)"
    >
      {{ option.label }}
    </button>
  </div>
</template>
