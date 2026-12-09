<script setup lang="ts">
import { computed, watch } from 'vue';
import { Bell, Home, MessageCircle, User, Users } from 'lucide-vue-next';
import { useScrollDirection } from '@/composables/useScrollDirection';
import { usePreferenceStore } from '@/stores/user';
import { SURFACE_OPTICS } from '@/lib/liquid-glass/constants';
import LiquidGlassLayer from '@/components/glass/LiquidGlassLayer.vue';
import LiquidGlassLens from '@/components/glass/LiquidGlassLens.vue';

const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const preferences = usePreferenceStore();
const { isHidden, prefersReducedMotion, reset } = useScrollDirection({
  threshold: 48,
  hysteresis: 16
});

watch(
  () => route.path,
  () => {
    reset();
  }
);

const userId = computed(() => preferences.preferences.user.id);
const signedIn = computed(() => preferences.isLoggedIn);
const dockCfg = SURFACE_OPTICS.dock;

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

const activeIndex = computed(() =>
  items.value.findIndex(item => item.match(route.path))
);

const activeKey = computed(() =>
  activeIndex.value >= 0 ? items.value[activeIndex.value]!.key : null
);
</script>

<template>
  <nav
    data-glass-host=""
    class="fixed inset-x-4 bottom-3 z-40 mx-auto flex h-[64px] max-w-[400px] items-center rounded-full p-1.5 liquid-glass-dock transition-[transform,opacity] duration-220 ease-[var(--ease-spring)] md:hidden"
    :class="isHidden && !prefersReducedMotion ? 'translate-y-[calc(100%+24px)] opacity-0 pointer-events-none' : 'translate-y-0 opacity-100'"
    :aria-hidden="isHidden && !prefersReducedMotion ? 'true' : undefined"
    :aria-label="t('nav.main.home')"
  >
    <LiquidGlassLayer
      :material="dockCfg.material"
      :tint="dockCfg.tint"
      :blur="dockCfg.blur"
      :optics="dockCfg.optics"
      :live="true"
      :swell="false"
      :pull="false"
    />
    <div
      role="tablist"
      data-glass-host=""
      :aria-label="t('nav.main.home')"
      class="relative isolate grid h-full w-full items-center"
      :style="{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }"
    >
      <LiquidGlassLens :value="activeKey" />
      <NuxtLink
        v-for="(item, index) in items"
        :key="item.key"
        role="tab"
        :to="item.to"
        :aria-selected="index === activeIndex"
        class="pressable relative z-10 flex h-full min-w-0 flex-col items-center justify-center gap-0.5 rounded-full px-1 transition-colors [[data-glass-moving]_&]:transition-none"
        :class="
          index === activeIndex
            ? 'text-primary font-semibold [[data-glass-traveling]_&]:text-muted-foreground'
            : 'text-muted-foreground hover:text-foreground'
        "
      >
        <span
          v-if="index === activeIndex"
          aria-hidden="true"
          data-glass-highlight=""
          class="liquid-glass-active-pill pointer-events-none absolute inset-0 rounded-full transition-opacity duration-150 [[data-glass-moving]_&]:opacity-0"
        />
        <component
          :is="item.icon"
          class="relative z-20 size-[19px]"
          :stroke-width="index === activeIndex ? 2.15 : 1.75"
        />
        <span class="relative z-20 max-w-full truncate text-[10px] leading-tight">
          {{ item.label }}
        </span>
      </NuxtLink>
    </div>
  </nav>
</template>
