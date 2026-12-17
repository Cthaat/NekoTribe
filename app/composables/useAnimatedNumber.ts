// composables/useAnimatedNumber.ts
import { ref, watch, onMounted, onBeforeUnmount, type Ref } from 'vue';
import { prefersReducedMotion } from '@/lib/motion/spring';

/**
 * SSR-safe Vue Composable that animates a numeric ref smoothly toward its target,
 * honoring prefers-reduced-motion and cleaning up active animation frames on unmount.
 */
export function useAnimatedNumber(
  target: Ref<number>,
  options: { duration?: number } = {}
) {
  const { duration = 600 } = options;
  const animatedValue = ref(target.value);
  let rafId: number | null = null;

  const stop = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  onMounted(() => {
    watch(
      target,
      newValue => {
        stop();
        if (prefersReducedMotion() || !Number.isFinite(newValue)) {
          animatedValue.value = newValue;
          return;
        }
        const startValue = animatedValue.value;
        if (startValue === newValue) return;
        const startTime = performance.now();

        const step = (timestamp: number) => {
          const elapsed = timestamp - startTime;
          const progress = Math.min(elapsed / duration, 1);
          const easedProgress = 1 - Math.pow(1 - progress, 3);

          animatedValue.value =
            startValue + (newValue - startValue) * easedProgress;

          if (progress < 1) {
            rafId = requestAnimationFrame(step);
          } else {
            rafId = null;
          }
        };

        rafId = requestAnimationFrame(step);
      },
      { immediate: true }
    );
  });

  onBeforeUnmount(stop);

  return animatedValue;
}
