<!--
  移动端底部固定液态玻璃导航栏组件（MobileTabBar）。
  仅在 md 断点以下展示，负责主路由切换、向下滚动微缩收拢（遵循系统减少动态偏好）
  以及跨 Tab 手势滑动切换（useLiquidScrub + LiquidGlassLayer/Lens 光学折射层）。
-->
<script setup lang="ts">
import { computed, watch } from 'vue';
import { Bell, Home, MessageCircle, User, Users } from 'lucide-vue-next';
import { useLiquidScrub } from '@/composables/useLiquidScrub';
import { useScrollDirection } from '@/composables/useScrollDirection';
import { usePreferenceStore } from '@/stores/user';
import { SURFACE_OPTICS } from '@/lib/liquid-glass/constants';
import LiquidGlassLayer from '@/components/glass/LiquidGlassLayer.vue';
import LiquidGlassLens from '@/components/glass/LiquidGlassLens.vue';

const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const preferences = usePreferenceStore();
// 监听页面纵向滚动方向（阈值 48px、迟滞 16px 防抖动）以触发底栏微缩态
const { isHidden, prefersReducedMotion, reset } = useScrollDirection({
  threshold: 48,
  hysteresis: 16
});
// 开启减少动态偏好时禁止缩放收拢，保证无障碍体验
const condensed = computed(() => isHidden.value && !prefersReducedMotion.value);

// 路由切换后重置滚动收拢状态，防止新页面首屏底栏处于缩小态
watch(
  () => route.path,
  () => {
    reset();
  }
);

const userId = computed(() => preferences.preferences.user.id);
const signedIn = computed(() => preferences.isLoggedIn);
const dockCfg = SURFACE_OPTICS.dock;

/** 底部 5 个主导航项配置，按登录状态动态决定通知与个人中心的目标路由及高亮匹配规则 */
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

/** 当前路径命中的导航索引与标识键，用于驱动高亮态与液态玻璃透镜位移 */
const activeIndex = computed(() =>
  items.value.findIndex(item => item.match(route.path))
);

const activeKey = computed(() =>
  activeIndex.value >= 0 ? items.value[activeIndex.value]!.key : null
);

// 绑定跨 Tab 按住滑动（Scrub）手势，松手时自动导航至目标导航项
const { events, pressed, pillStyle, itemStyle } = useLiquidScrub(activeIndex, index => {
  const item = items.value[index];
  if (item) void navigateTo(item.to);
});
</script>

<template>
  <nav
    class="fixed inset-x-4 bottom-3 z-40 mx-auto flex h-[64px] max-w-[400px] origin-bottom items-center rounded-full p-1.5 liquid-glass-dock transition-[translate,scale] duration-220 ease-[var(--ease-spring)] focus-within:translate-y-0 focus-within:scale-100 motion-reduce:transition-none md:hidden"
    :class="condensed ? 'translate-y-1 scale-[0.96]' : 'translate-y-0 scale-100'"
    :data-condensed="condensed"
    :aria-label="t('nav.main.home')"
  >
    <!-- 底层液态玻璃光学折射背景 -->
    <LiquidGlassLayer
      :material="dockCfg.material"
      :tint="dockCfg.tint"
      :blur="dockCfg.blur"
      :optics="dockCfg.optics"
      :live="true"
      :swell="false"
      :pull="false"
    />
    <!-- 导航项等宽网格容器，承载跨项滑动事件与动态指示胶囊 -->
    <div
      role="tablist"
      data-glass-host=""
      :aria-label="t('nav.main.home')"
      v-on="events"
      :data-pressed="pressed"
      class="liquid-scrub relative isolate grid h-full w-full items-center"
      :style="{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }"
    >
      <LiquidGlassLens :value="activeKey" />
      <span
        v-if="pressed"
        aria-hidden="true"
        class="liquid-glass-active-pill pointer-events-none absolute inset-y-0 left-0 rounded-full scrub-pill"
        :style="{
          width: `${100 / items.length}%`,
          ...pillStyle
        }"
      />
      <NuxtLink
        v-for="(item, index) in items"
        :key="item.key"
        role="tab"
        :to="item.to"
        data-scrub-item
        :aria-current="index === activeIndex ? 'page' : undefined"
        :aria-selected="index === activeIndex"
        :style="itemStyle(index)"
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
          :class="pressed ? 'opacity-0' : undefined"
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
