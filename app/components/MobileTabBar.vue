<script setup lang="ts">
import { computed, ref } from 'vue';
import { Bell, Home, MessageCircle, User, Users } from 'lucide-vue-next';
import { usePreferenceStore } from '@/stores/user';
import { interpolateTabRect, predictTargetTab, type TabRect } from '@/composables/useTabScrub';

const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const preferences = usePreferenceStore();

const userId = computed(() => preferences.preferences.user.id);
const signedIn = computed(() => preferences.isLoggedIn);

const items = computed(() => [
  {
    key: 'home',
    label: t('nav.main.home'),
    to: localePath('/'),
    icon: Home,
    match: (path: string) => path === localePath('/')
  },
  {
    key: 'groups',
    label: t('nav.main.groups'),
    to: localePath('/groups/discover'),
    icon: Users,
    match: (path: string) => path.includes('/groups')
  },
  {
    key: 'notifications',
    label: t('nav.main.notifications'),
    to: signedIn.value ? localePath(`/user/${userId.value}/notifications`) : localePath('/auth/login'),
    icon: Bell,
    match: (path: string) => path.includes('/notifications')
  },
  {
    key: 'chat',
    label: t('nav.main.chat'),
    to: localePath('/chat'),
    icon: MessageCircle,
    match: (path: string) => path.includes('/chat')
  },
  {
    key: 'profile',
    label: t('nav.main.me'),
    to: signedIn.value ? localePath(`/user/${userId.value}/profile`) : localePath('/account/overview'),
    icon: User,
    match: (path: string) => path.includes('/profile') || path.includes('/account')
  }
]);

const activeIndex = computed(() => items.value.findIndex(item => item.match(route.path)));

const scrubbing = ref(false);
const scrubRect = ref<TabRect | null>(null);
const scrubTargetIndex = ref(-1);

interface NavDrag {
  id: number;
  root: HTMLElement;
  rootLeft: number;
  startX: number;
  startY: number;
  lastX: number;
  lastTime: number;
  velocity: number;
  moved: boolean;
  reduced: boolean;
  rects: TabRect[];
}

let drag: NavDrag | undefined;
let suppressClick = false;
let suppressTimer: ReturnType<typeof setTimeout> | undefined;

function resetNavDrag() {
  drag = undefined;
  scrubbing.value = false;
  scrubRect.value = null;
  scrubTargetIndex.value = -1;
}

function onPointerDown(e: PointerEvent) {
  if (drag || !e.isPrimary || e.button !== 0) return;
  const root = e.currentTarget as HTMLElement | null;
  if (!root) return;
  const links = Array.from(root.querySelectorAll<HTMLElement>('a'));
  if (links.length < 2) return;
  const rootRect = root.getBoundingClientRect();
  const rects = links.map(el => {
    const r = el.getBoundingClientRect();
    return { left: r.left - rootRect.left, width: r.width };
  });
  if (rects.every(r => r.width <= 0)) return;
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  suppressClick = false;
  drag = {
    id: e.pointerId,
    root,
    rootLeft: rootRect.left,
    startX: e.clientX,
    startY: e.clientY,
    lastX: e.clientX,
    lastTime: e.timeStamp,
    velocity: 0,
    moved: false,
    reduced,
    rects,
  };
}

function onPointerMove(e: PointerEvent) {
  if (!drag || drag.id !== e.pointerId) return;
  if (!drag.moved) {
    const dx = Math.abs(e.clientX - drag.startX);
    const dy = Math.abs(e.clientY - drag.startY);
    if (dy > 8 && dy > dx) {
      resetNavDrag();
      return;
    }
    if (dx < 6) return;
    drag.moved = true;
    scrubbing.value = true;
    try {
      drag.root.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic capture failures.
    }
  }
  const pointerX = e.clientX - drag.rootLeft;
  const dt = Math.max(8, e.timeStamp - drag.lastTime);
  drag.velocity = (e.clientX - drag.lastX) / dt;
  drag.lastX = e.clientX;
  drag.lastTime = e.timeStamp;

  const interp = interpolateTabRect(drag.rects, pointerX, drag.reduced);
  scrubRect.value = { left: interp.left, width: interp.width };
  scrubTargetIndex.value = interp.nearestIndex;
}

function onPointerUp(e: PointerEvent) {
  if (!drag || drag.id !== e.pointerId) return;
  const current = drag;
  if (!current.moved) {
    resetNavDrag();
    return;
  }
  const velocity = e.timeStamp - current.lastTime > 90 ? 0 : current.velocity;
  const pointerX = e.clientX - current.rootLeft;
  const enabled = current.rects.map((_, i) => i);
  const targetIdx = predictTargetTab(current.rects, pointerX, velocity, enabled);
  try {
    current.root.releasePointerCapture?.(e.pointerId);
  } catch {
    // Ignore
  }
  resetNavDrag();
  suppressClick = true;
  if (suppressTimer !== undefined) clearTimeout(suppressTimer);
  suppressTimer = setTimeout(() => {
    suppressClick = false;
    suppressTimer = undefined;
  }, 0);

  const target = targetIdx >= 0 ? items.value[targetIdx] : undefined;
  if (target) {
    void navigateTo(target.to);
  }
}

function onPointerCancel(e: PointerEvent) {
  if (!drag || drag.id !== e.pointerId) return;
  resetNavDrag();
}

function onClickCapture(e: MouseEvent) {
  if (!suppressClick) return;
  suppressClick = false;
  e.preventDefault();
  e.stopPropagation();
}

const indicatorStyle = computed(() => {
  if (scrubbing.value && scrubRect.value) {
    const centerLeft = scrubRect.value.left + scrubRect.value.width / 2 - 24;
    return {
      width: '32px',
      transform: `translate3d(${centerLeft}px, 0, 0)`,
      opacity: 1,
      transition: 'none',
    };
  }
  const idx = activeIndex.value;
  if (idx < 0 || items.value.length === 0) {
    return {
      width: '20%',
      transform: 'translate3d(0, 0, 0)',
      opacity: 0,
    };
  }
  return {
    width: '20%',
    transform: `translate3d(${idx * 100}%, 0, 0)`,
    opacity: 1,
  };
});
</script>

<template>
  <nav
    class="fixed inset-x-0 bottom-0 z-40 grid h-16 grid-cols-5 border-t bg-background/95 px-2 backdrop-blur supports-[backdrop-filter]:bg-background/85 md:hidden"
    :class="scrubbing && 'cursor-grabbing select-none touch-pan-y'"
    :aria-label="t('nav.main.home')"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @click.capture="onClickCapture"
  >
    <div
      aria-hidden="true"
      class="pointer-events-none absolute inset-x-2 top-0"
    >
      <span
        class="flex justify-center transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none"
        :style="indicatorStyle"
      >
        <span class="h-[2px] w-8 rounded-full bg-foreground" />
      </span>
    </div>
    <NuxtLink
      v-for="(item, index) in items"
      :key="item.key"
      :to="item.to"
      :aria-current="item.match(route.path) ? 'page' : undefined"
      class="flex flex-col items-center justify-center gap-1 rounded-md px-1 text-[11px] transition-[color,transform] duration-150 active:scale-95"
      :class="
        item.match(route.path) || (scrubbing && scrubTargetIndex === index)
          ? 'font-semibold text-foreground'
          : 'text-muted-foreground hover:text-foreground'
      "
    >
      <component
        :is="item.icon"
        class="size-5 transition-transform duration-150"
        :stroke-width="item.match(route.path) || (scrubbing && scrubTargetIndex === index) ? 2.2 : 1.75"
      />
      <span class="max-w-full truncate leading-none">
        {{ item.label }}
      </span>
    </NuxtLink>
  </nav>
</template>
