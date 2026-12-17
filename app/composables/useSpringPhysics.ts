import { computed, onBeforeUnmount } from 'vue';
import {
  createSpring,
  MOTION_FEEL_PRESETS,
  normalizeMotionFeel,
  type MotionFeel,
  type SpringConfig,
  type SpringController
} from '@/lib/motion/spring';
import { usePreferenceStore } from '@/stores/user';

/**
 * Reactive access to the user's global motion feel curve + auto-cleaned spring controllers.
 */
export function useSpringPhysics() {
  const pref = usePreferenceStore();
  const springs = new Set<SpringController>();

  const motionFeel = computed<MotionFeel>({
    get: () => normalizeMotionFeel(pref.preferences.motion_feel),
    set: (next: MotionFeel) => {
      pref.updatePreference('motion_feel', normalizeMotionFeel(next));
    }
  });

  const springConfig = computed<SpringConfig>(
    () => MOTION_FEEL_PRESETS[motionFeel.value]
  );

  function spring(
    initialValue: number,
    onUpdate: (value: number) => void,
    overrideConfig?: () => SpringConfig
  ): SpringController {
    const controller = createSpring(
      initialValue,
      onUpdate,
      overrideConfig ?? (() => springConfig.value)
    );
    springs.add(controller);
    return controller;
  }

  onBeforeUnmount(() => {
    for (const s of springs) {
      s.stop();
    }
    springs.clear();
  });

  return {
    motionFeel,
    springConfig,
    spring
  };
}
