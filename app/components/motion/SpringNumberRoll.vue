<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { SpringController } from '@/lib/motion/spring';
import { useSpringPhysics } from '@/composables/useSpringPhysics';

const props = defineProps<{
  value: number;
}>();

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

const { spring, springConfig } = useSpringPhysics();

const normalizedDigits = computed(() => {
  const safe = Number.isFinite(props.value) ? Math.max(0, Math.round(props.value)) : 0;
  return String(safe).split('').map((d) => Number(d));
});

const positions = ref<number[]>([...normalizedDigits.value]);
const controllers: SpringController[] = [];

function syncControllers(digits: number[], instant = false) {
  while (controllers.length < digits.length) {
    const idx = controllers.length;
    const initial = digits[idx] ?? 0;
    positions.value[idx] = initial;
    const ctrl = spring(initial, (val) => {
      positions.value[idx] = val;
    });
    controllers.push(ctrl);
  }
  while (controllers.length > digits.length) {
    const removed = controllers.pop();
    removed?.stop();
    positions.value.pop();
  }
  digits.forEach((digit, idx) => {
    const ctrl = controllers[idx];
    if (!ctrl) return;
    if (instant) {
      ctrl.snap(digit);
    } else {
      const cfg = springConfig.value;
      // Subtle right-to-left inertia stagger so multi-digit transitions feel liquid
      ctrl.to(digit, {
        stiffness: cfg.stiffness,
        damping: cfg.damping,
        mass: cfg.mass + idx * 0.06
      });
    }
  });
}

syncControllers(normalizedDigits.value, true);

watch(normalizedDigits, (next, prev) => {
  const lengthChanged = next.length !== prev.length;
  if (lengthChanged) {
    syncControllers(next, false);
  } else {
    syncControllers(next, false);
  }
});

onBeforeUnmount(() => {
  for (const ctrl of controllers) {
    ctrl.stop();
  }
  controllers.length = 0;
});
</script>

<template>
  <span
    class="inline-flex items-baseline tabular-nums leading-[1.15]"
    :aria-label="String(Math.max(0, Math.round(value)))"
  >
    <span
      v-for="(_, index) in normalizedDigits"
      :key="index"
      aria-hidden="true"
      class="nf-digit-mask relative inline-block h-[1.15em] overflow-hidden"
    >
      <span
        class="flex flex-col will-change-transform"
        :style="{ transform: `translate3d(0, ${-((positions[index] ?? 0) * 1.15)}em, 0)` }"
      >
        <span
          v-for="digit in DIGITS"
          :key="digit"
          class="flex h-[1.15em] items-center justify-center"
        >
          {{ digit }}
        </span>
      </span>
    </span>
  </span>
</template>

<style scoped>
.nf-digit-mask {
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 16%, #000 84%, transparent 100%);
  mask-image: linear-gradient(to bottom, transparent 0%, #000 16%, #000 84%, transparent 100%);
}
</style>
