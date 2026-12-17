<!--
  外观与显示偏好设置页面（/account/appearance）。
  提供 Liquid Glass v3.2 实时交互预览舞台（同步监测全局玻璃渲染引擎状态），
  并将主题模式、玻璃质感强度、显示语言、字号大小及紧凑模式双向同步至偏好 Store。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  Home,
  Languages,
  LayoutGrid,
  MessageCircle,
  Palette,
  Sparkles,
  Type,
  Users
} from 'lucide-vue-next';
import { usePreferenceStore } from '@/stores/user';
import type { GlassIntensity, LanguageCode } from '@/stores/type';
import { Button } from '@/components/ui/button';
import UserAvatar from '@/components/UserAvatar.vue';
import LiquidGlassBadge from '@/components/glass/LiquidGlassBadge.vue';
import LiquidGlassButton from '@/components/glass/LiquidGlassButton.vue';
import LiquidGlassCard from '@/components/glass/LiquidGlassCard.vue';
import LiquidGlassLens from '@/components/glass/LiquidGlassLens.vue';
import LiquidGlassSegmented from '@/components/glass/LiquidGlassSegmented.vue';
import LiquidGlassSlideToConfirm from '@/components/glass/LiquidGlassSlideToConfirm.vue';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';

const pref = usePreferenceStore();
const { locale, t, setAppLocale } = useAppLocale();

// 主题模式双向绑定，写入后通过偏好 Store 持久化并切换全局明暗样式
const theme = computed({
  get: () => pref.preferences.theme_mode,
  set: v => pref.updatePreference('theme_mode', v)
});

// 玻璃光学强度双向绑定，将非 'subtle' 历史/缺省值归一为 'standard'
const glassIntensity = computed<GlassIntensity>({
  get: () => (pref.preferences.glass_intensity === 'subtle' ? 'subtle' : 'standard'),
  set: v => pref.updatePreference('glass_intensity', v)
});

// 紧凑排版模式开关
const compact = computed({
  get: () => pref.preferences.compact_mode,
  set: v => pref.updatePreference('compact_mode', v)
});

// 全局界面字号缩放档位
const fontSize = computed({
  get: () => pref.preferences.font_size,
  set: v => pref.updatePreference('font_size', v)
});

// 界面语言双向绑定，切换时异步更新 i18n locale 与路由语言前缀
const lang = computed({
  get: () => locale.value,
  set: (v: LanguageCode) => {
    void setAppLocale(v);
  }
});

// 实时预览舞台的交互演示状态与当前检测到的底层玻璃渲染引擎
const studioTab = ref<'optics' | 'motion'>('optics');
const dockTab = ref<'home' | 'groups' | 'chat'>('home');
const pulseCount = ref(0);
const activeEngine = ref<'webgl2' | 'blink' | 'fallback'>('fallback');

const studioTabs = computed(() => [
  { value: 'optics', label: t('account.appearance.studioTabOptics') },
  { value: 'motion', label: t('account.appearance.studioTabMotion') }
]);

const dockPreviewItems = computed(() => [
  { value: 'home' as const, label: t('nav.main.home'), icon: Home },
  { value: 'groups' as const, label: t('nav.main.groups'), icon: Users },
  { value: 'chat' as const, label: t('nav.main.chat'), icon: MessageCircle }
]);

/** 读取根节点 data-glass-engine 属性，同步实际运行的玻璃光学渲染引擎状态 */
function refreshEngineStatus(): void {
  // SSR 阶段无 document 对象，直接跳过
  if (typeof document === 'undefined') return;
  const eng = document.documentElement.dataset.glassEngine;
  activeEngine.value = eng === 'webgl2' ? 'webgl2' : eng === 'blink' ? 'blink' : 'fallback';
}

let engineObserver: MutationObserver | null = null;

onMounted(() => {
  refreshEngineStatus();
  // 监听 <html> 上的引擎标记变更，确保运行时降级或 WebGL2 上下文初始化完成后徽章即时刷新
  engineObserver = new MutationObserver(refreshEngineStatus);
  engineObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-glass-engine']
  });
});

onBeforeUnmount(() => {
  engineObserver?.disconnect();
});
</script>

<template>
  <div class="grid gap-4">
    <!-- 顶部实时预览区：集中展示 Liquid Glass 卡片、分段器、按钮、滑块及浮动 Dock 的光学与动效表现 -->
    <section class="bento-card grid gap-4 p-5 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs font-semibold tracking-wide text-muted-foreground">
          {{ t('account.appearance.previewTitle') }}
        </span>
        <span class="status-pill-online inline-flex items-center gap-1.5 px-2.5 py-0.5 text-[11px] font-semibold">
          <span class="size-1.5 rounded-full bg-[var(--status-online-fg)]" />
          {{
            activeEngine === 'webgl2'
              ? t('account.appearance.studioEngineWebgl')
              : t('account.appearance.studioEngineFallback')
          }}
        </span>
      </div>

      <!-- Interactive Liquid Glass v3.2 Live Studio over atmospheric tonal surface -->
      <div class="liquid-glass-stage bg-subtle-grid relative mx-auto w-full max-w-[460px] overflow-hidden rounded-[28px] border border-border/60 bg-secondary/75 p-4 pb-20 sm:p-5 sm:pb-20">
        <!-- Geometric colour accents behind glass so rim refraction & lens travel are directly observable -->
        <div
          aria-hidden="true"
          class="pointer-events-none absolute -top-10 -left-8 size-36 rounded-full bg-primary/25 blur-xl"
        />
        <div
          aria-hidden="true"
          class="pointer-events-none absolute top-14 -right-6 size-32 rounded-full bg-sky-400/25 blur-xl"
        />

        <div class="relative z-10 grid gap-3.5">
          <div class="relative">
            <LiquidGlassCard :blur="8" :tint="0.78" class="p-4">
              <div class="flex items-start gap-2.5">
                <UserAvatar :name="t('account.appearance.previewSampleName')" :seed="7" size="sm" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-2">
                    <div class="truncate text-sm font-semibold text-foreground">
                      {{ t('account.appearance.previewSampleName') }}
                    </div>
                    <span class="status-pill-online inline-flex shrink-0 items-center gap-1 px-2 py-0.5 text-[10px] font-semibold">
                      <span class="size-1.5 rounded-full bg-[var(--status-online-fg)]" />
                      {{ t('chat.status.online') }}
                    </span>
                  </div>
                  <p class="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {{ t('account.appearance.previewSampleMsg') }}
                  </p>
                </div>
              </div>
              <div class="bento-tile mt-3 px-3 py-2 text-[11px] text-muted-foreground">
                {{ t('account.appearance.glassDescription') }}
              </div>
            </LiquidGlassCard>
            <LiquidGlassBadge
              :label="t('account.appearance.studioBadge')"
              class="absolute -top-2 -right-2 z-20"
            />
          </div>

          <!-- Row 1 (40px): Segmented traveling lens + clear/tinted buttons -->
          <div class="flex flex-wrap items-center gap-2">
            <LiquidGlassSegmented
              v-model="studioTab"
              :items="studioTabs"
              :aria-label="t('account.appearance.previewTitle')"
              tone="tonal"
              class="min-w-[160px]"
            />
            <LiquidGlassButton
              size="md"
              material="clear"
              @click="pulseCount++"
            >
              {{ t('account.appearance.studioClearAction') }}
            </LiquidGlassButton>
            <LiquidGlassButton
              size="md"
              material="tinted"
              class="bg-primary text-primary-foreground"
              @click="glassIntensity = glassIntensity === 'standard' ? 'subtle' : 'standard'"
            >
              {{ t('account.appearance.studioTintedAction') }}
            </LiquidGlassButton>
          </div>

          <!-- Row 2 (40px): Interactive Drag / Slide-to-Confirm thumb -->
          <LiquidGlassSlideToConfirm
            size="sm"
            :label="t('account.appearance.studioSlideLabel')"
            :pending-label="t('account.appearance.studioSlidePending')"
            :success-label="t('account.appearance.studioSlideSuccess')"
            :hint="false"
            @confirm="pulseCount++"
          />
        </div>

        <!-- Floating Liquid Glass dock preview with live traveling Lens -->
        <LiquidGlassSurface
          preset="dock"
          class="absolute inset-x-4 bottom-3 flex h-[48px] items-center rounded-full p-1"
        >
          <div
            role="tablist"
            data-glass-host=""
            :aria-label="t('account.appearance.previewTitle')"
            class="relative isolate grid h-full w-full grid-cols-3 items-center gap-0.5"
          >
            <LiquidGlassLens :value="dockTab" />
            <button
              v-for="item in dockPreviewItems"
              :key="item.value"
              role="tab"
              type="button"
              :aria-selected="dockTab === item.value"
              class="pressable relative z-10 flex h-full flex-col items-center justify-center gap-0.5 rounded-full px-1 transition-colors [[data-glass-moving]_&]:transition-none"
              :class="
                dockTab === item.value
                  ? 'font-semibold text-primary [[data-glass-traveling]_&]:text-muted-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              "
              @click="dockTab = item.value"
            >
              <span
                v-if="dockTab === item.value"
                aria-hidden="true"
                data-glass-highlight=""
                class="liquid-glass-active-pill pointer-events-none absolute inset-0 rounded-full transition-opacity duration-150 [[data-glass-moving]_&]:opacity-0"
              />
              <component
                :is="item.icon"
                class="relative z-20 size-3.5"
                :stroke-width="dockTab === item.value ? 2.15 : 1.75"
              />
              <span class="relative z-20 max-w-full truncate text-[9px] leading-none">{{ item.label }}</span>
            </button>
          </div>
        </LiquidGlassSurface>
      </div>
    </section>

    <!-- 下方偏好配置卡片网格：主题模式、玻璃质感强度、语言、字号与紧凑模式 -->
    <section class="grid gap-4 lg:grid-cols-2">
      <article class="bento-card grid gap-4 p-5">
        <header class="flex items-center gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground"
          >
            <Palette class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h3 class="text-base font-semibold tracking-tight">
              {{ t('account.appearance.theme') }}
            </h3>
            <p class="text-xs text-muted-foreground">
              {{ t('account.appearance.description') }}
            </p>
          </div>
        </header>
        <div class="flex flex-wrap gap-2">
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="theme === 'light' ? 'default' : 'secondary'"
            @click="theme = 'light'"
          >
            {{ t('account.appearance.themeLight') }}
          </Button>
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="theme === 'dark' ? 'default' : 'secondary'"
            @click="theme = 'dark'"
          >
            {{ t('account.appearance.themeDark') }}
          </Button>
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="theme === 'system' ? 'default' : 'secondary'"
            @click="theme = 'system'"
          >
            {{ t('account.appearance.themeSystem') }}
          </Button>
        </div>
      </article>

      <article class="bento-card grid gap-4 p-5">
        <header class="flex items-center gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground"
          >
            <Sparkles class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h3 class="text-base font-semibold tracking-tight">
              {{ t('account.appearance.glass') }}
            </h3>
            <p class="text-xs text-muted-foreground">
              {{ t('account.appearance.glassDescription') }}
            </p>
          </div>
        </header>
        <div class="flex flex-wrap gap-2">
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="glassIntensity === 'standard' ? 'default' : 'secondary'"
            @click="glassIntensity = 'standard'"
          >
            {{ t('account.appearance.glassStandard') }}
          </Button>
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="glassIntensity === 'subtle' ? 'default' : 'secondary'"
            @click="glassIntensity = 'subtle'"
          >
            {{ t('account.appearance.glassSubtle') }}
          </Button>
        </div>
      </article>

      <article class="bento-card grid gap-4 p-5">
        <header class="flex items-center gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground"
          >
            <Languages class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h3 class="text-base font-semibold tracking-tight">
              {{ t('account.appearance.language') }}
            </h3>
          </div>
        </header>
        <div class="flex flex-wrap gap-2">
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="lang === 'zh' ? 'default' : 'secondary'"
            @click="lang = 'zh'"
          >
            {{ t('preferences.language.zh') }}
          </Button>
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="lang === 'en' ? 'default' : 'secondary'"
            @click="lang = 'en'"
          >
            {{ t('preferences.language.en') }}
          </Button>
        </div>
      </article>

      <article class="bento-card grid gap-4 p-5">
        <header class="flex items-center gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground"
          >
            <Type class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h3 class="text-base font-semibold tracking-tight">
              {{ t('account.appearance.fontSize') }}
            </h3>
          </div>
        </header>
        <div class="flex flex-wrap gap-2">
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="fontSize === 'small' ? 'default' : 'secondary'"
            @click="fontSize = 'small'"
          >
            {{ t('account.appearance.fontSmall') }}
          </Button>
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="fontSize === 'normal' ? 'default' : 'secondary'"
            @click="fontSize = 'normal'"
          >
            {{ t('account.appearance.fontNormal') }}
          </Button>
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="fontSize === 'large' ? 'default' : 'secondary'"
            @click="fontSize = 'large'"
          >
            {{ t('account.appearance.fontLarge') }}
          </Button>
        </div>
      </article>

      <article class="bento-card grid gap-4 p-5 lg:col-span-2">
        <header class="flex items-center gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground"
          >
            <LayoutGrid class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h3 class="text-base font-semibold tracking-tight">
              {{ t('account.appearance.compactMode') }}
            </h3>
          </div>
        </header>
        <div class="flex flex-wrap gap-2">
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="!compact ? 'default' : 'secondary'"
            @click="compact = false"
          >
            {{ t('account.appearance.compactOff') }}
          </Button>
          <Button
            class="pressable h-9 rounded-full border-0 font-semibold"
            :variant="compact ? 'default' : 'secondary'"
            @click="compact = true"
          >
            {{ t('account.appearance.compactOn') }}
          </Button>
        </div>
      </article>
    </section>
  </div>
</template>
