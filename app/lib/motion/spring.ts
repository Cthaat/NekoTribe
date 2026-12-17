export type MotionFeel = 'crisp' | 'silky' | 'springy';

export interface SpringConfig {
  stiffness: number;
  damping: number;
  mass: number;
}

export const DEFAULT_MOTION_FEEL: MotionFeel = 'silky';

export const MOTION_FEEL_PRESETS: Record<MotionFeel, SpringConfig> = {
  crisp: { stiffness: 500, damping: 42, mass: 0.9 },
  silky: { stiffness: 280, damping: 30, mass: 0.95 },
  springy: { stiffness: 330, damping: 22, mass: 0.9 }
};

export function normalizeMotionFeel(value: unknown): MotionFeel {
  if (value === 'crisp' || value === 'silky' || value === 'springy') {
    return value;
  }
  return DEFAULT_MOTION_FEEL;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface SpringController {
  readonly value: number;
  readonly target: number;
  readonly velocity: number;
  snap: (next: number) => void;
  to: (next: number, override?: Partial<SpringConfig>) => void;
  stop: () => void;
}

/**
 * 60/120fps velocity-preserving spring integrator.
 * Interruptible mid-flight: changing target mid-animation retains current momentum.
 */
export function createSpring(
  initialValue: number,
  onUpdate: (value: number) => void,
  getConfig: () => SpringConfig = () => MOTION_FEEL_PRESETS[DEFAULT_MOTION_FEEL]
): SpringController {
  let x = initialValue;
  let v = 0;
  let target = initialValue;
  let rafId: number | null = null;
  let lastTime = 0;
  let activeOverride: Partial<SpringConfig> | undefined;

  const stop = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
  };

  const snap = (next: number) => {
    stop();
    x = next;
    target = next;
    v = 0;
    activeOverride = undefined;
    onUpdate(x);
  };

  const step = (now: number) => {
    const dt = Math.min(Math.max((now - lastTime) / 1000, 0.001), 0.032);
    lastTime = now;
    const base = getConfig();
    const stiffness = activeOverride?.stiffness ?? base.stiffness;
    const damping = activeOverride?.damping ?? base.damping;
    const mass = activeOverride?.mass ?? base.mass;

    // Two integration substeps keep high stiffness stable on 60Hz displays.
    const substeps = 2;
    const h = dt / substeps;
    for (let i = 0; i < substeps; i++) {
      const force = -stiffness * (x - target);
      const damp = -damping * v;
      const accel = (force + damp) / mass;
      v += accel * h;
      x += v * h;
    }

    const settled = Math.abs(target - x) < 0.002 && Math.abs(v) < 0.01;
    if (settled) {
      x = target;
      v = 0;
      rafId = null;
      onUpdate(x);
      return;
    }

    onUpdate(x);
    rafId = requestAnimationFrame(step);
  };

  const to = (next: number, override?: Partial<SpringConfig>) => {
    target = next;
    activeOverride = override;
    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      snap(next);
      return;
    }
    if (Math.abs(target - x) < 0.0005 && Math.abs(v) < 0.001) {
      snap(next);
      return;
    }
    if (rafId === null) {
      lastTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
      rafId = requestAnimationFrame(step);
    }
  };

  return {
    get value() {
      return x;
    },
    get target() {
      return target;
    },
    get velocity() {
      return v;
    },
    snap,
    to,
    stop
  };
}
