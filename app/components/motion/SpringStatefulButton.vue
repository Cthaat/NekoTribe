<script setup lang="ts">
import { nextTick, onMounted, reactive, ref, watch } from 'vue';
import { Loader2 } from 'lucide-vue-next';
import { useSpringPhysics } from '@/composables/useSpringPhysics';

export type StatefulButtonPhase = 'idle' | 'loading' | 'done';

const props = withDefaults(
  defineProps<{
    phase: StatefulButtonPhase;
    idleLabel: string;
    loadingLabel: string;
    doneLabel: string;
    variant?: 'default' | 'outline';
    disabled?: boolean;
  }>(),
  {
    variant: 'outline',
    disabled: false
  }
);

const emit = defineEmits<{
  click: [event: MouseEvent];
}>();

const { spring } = useSpringPhysics();

const idleRef = ref<HTMLElement | null>(null);
const loadingRef = ref<HTMLElement | null>(null);
const doneRef = ref<HTMLElement | null>(null);

const scale = ref(1);
const widthPx = ref<number | null>(null);
const progress = reactive<Record<StatefulButtonPhase, number>>({
  idle: props.phase === 'idle' ? 1 : 0,
  loading: props.phase === 'loading' ? 1 : 0,
  done: props.phase === 'done' ? 1 : 0
});
const checkDrawn = ref(props.phase === 'done');

const spScale = spring(1, (v) => {
  scale.value = v;
});
const spWidth = spring(0, (v) => {
  widthPx.value = v;
});
const spLayers: Record<StatefulButtonPhase, ReturnType<typeof spring>> = {
  idle: spring(progress.idle, (v) => {
    progress.idle = v;
  }),
  loading: spring(progress.loading, (v) => {
    progress.loading = v;
  }),
  done: spring(progress.done, (v) => {
    progress.done = v;
  })
};

function measurePhaseWidth(phase: StatefulButtonPhase): number | null {
  const el = phase === 'idle' ? idleRef.value : phase === 'loading' ? loadingRef.value : doneRef.value;
  if (!el) return null;
  const w = Math.ceil(el.getBoundingClientRect().width);
  return w > 0 ? w + 32 : null;
}

function syncPhase(next: StatefulButtonPhase, instant = false) {
  const targetWidth = measurePhaseWidth(next);
  if (targetWidth !== null) {
    if (instant || widthPx.value === null) {
      spWidth.snap(targetWidth);
    } else {
      spWidth.to(targetWidth);
    }
  }
  (['idle', 'loading', 'done'] as const).forEach((key) => {
    const target = key === next ? 1 : 0;
    if (instant) spLayers[key].snap(target);
    else spLayers[key].to(target);
  });

  if (next === 'done') {
    checkDrawn.value = false;
    void nextTick(() => {
      requestAnimationFrame(() => {
        checkDrawn.value = true;
      });
    });
  } else {
    checkDrawn.value = false;
  }
}

function layerStyle(phase: StatefulButtonPhase) {
  const p = Math.max(0, Math.min(1, progress[phase]));
  return {
    opacity: p,
    transform: `translate3d(0, ${((1 - p) * 5).toFixed(2)}px, 0) scale(${(0.94 + 0.06 * p).toFixed(4)})`,
    filter: p < 0.99 ? `blur(${((1 - p) * 1.8).toFixed(2)}px)` : 'none',
    pointerEvents: p > 0.5 ? ('auto' as const) : ('none' as const)
  };
}

function onPointerDown() {
  if (props.disabled) return;
  spScale.to(0.965, { stiffness: 580, damping: 32, mass: 0.7 });
}

function onPointerRelease() {
  spScale.to(1);
}

onMounted(() => {
  void nextTick(() => syncPhase(props.phase, true));
});

watch(
  () => props.phase,
  (next) => {
    void nextTick(() => syncPhase(next, false));
  }
);

watch(
  () => [props.idleLabel, props.loadingLabel, props.doneLabel],
  () => {
    void nextTick(() => syncPhase(props.phase, true));
  }
);
</script>

<template>
  <button
    type="button"
    :disabled="disabled"
    class="relative inline-flex h-9 cursor-pointer select-none items-center justify-center overflow-hidden rounded-md px-4 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 will-change-transform"
    :class="variant === 'default'
      ? 'bg-primary text-primary-foreground hover:bg-primary/90'
      : 'border border-border bg-background text-foreground hover:bg-muted/50'"
    :style="{
      width: widthPx !== null ? `${widthPx}px` : undefined,
      transform: `scale(${scale.toFixed(4)})`
    }"
    @pointerdown="onPointerDown"
    @pointerup="onPointerRelease"
    @pointerleave="onPointerRelease"
    @pointercancel="onPointerRelease"
    @click="emit('click', $event)"
  >
    <span class="inline-grid place-items-center">
      <span
        ref="idleRef"
        class="col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
        :style="layerStyle('idle')"
      >
        <slot name="idle-icon" />
        <span>{{ idleLabel }}</span>
      </span>

      <span
        ref="loadingRef"
        class="col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
        :style="layerStyle('loading')"
      >
        <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
        <span>{{ loadingLabel }}</span>
      </span>

      <span
        ref="doneRef"
        class="col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
        :style="layerStyle('done')"
      >
        <svg
          class="size-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path
            class="spring-check-path"
            :class="{ 'is-drawn': checkDrawn }"
            d="M5 13l4 4L19 7"
          />
        </svg>
        <span>{{ doneLabel }}</span>
      </span>
    </span>
  </button>
</template>

<style scoped>
.spring-check-path {
  stroke-dasharray: 24;
  stroke-dashoffset: 24;
}

.spring-check-path.is-drawn {
  stroke-dashoffset: 0;
  transition: stroke-dashoffset 300ms var(--ease-tactile, cubic-bezier(0.22, 1, 0.36, 1)) 60ms;
}

@media (prefers-reduced-motion: reduce) {
  .spring-check-path.is-drawn {
    transition: none;
  }
}
</style>
