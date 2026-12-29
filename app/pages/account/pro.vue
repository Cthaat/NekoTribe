<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ArrowUpRight, Check, SlidersHorizontal } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import SpringSegmentedControl from '@/components/motion/SpringSegmentedControl.vue';
import SpringAccordionItem from '@/components/motion/SpringAccordionItem.vue';
import ProLiveUsageLedger from '@/components/pro/ProLiveUsageLedger.vue';
import ProComparisonTable from '@/components/pro/ProComparisonTable.vue';
import { useSpringPhysics } from '@/composables/useSpringPhysics';
import { useBillingSandbox } from './billing.vue';

type PricingMode = 'personal' | 'selfHost';

const { t, locale } = useAppLocale();
const { sandbox } = useBillingSandbox();
const zh = computed(() => locale.value === 'zh');
const localePath = useLocalePath();
const { spring } = useSpringPhysics();

const REPO_URL = 'https://github.com/Cthaat/NekoTribe';

const activeMode = ref<PricingMode>('personal');
const renderedMode = ref<PricingMode>('personal');
const outgoingMode = ref<PricingMode | null>(null);
const transitionDir = ref<1 | -1>(1);
const morphProgress = ref(1);

const stageRef = ref<HTMLElement | null>(null);
const activePanelRef = ref<HTMLElement | null>(null);
const stageHeight = ref<number | null>(null);
const heightSettled = ref(true);

const spStageHeight = spring(0, (h) => {
  stageHeight.value = h;
  if (stageHeight.value !== null && Math.abs(spStageHeight.target - h) < 0.6 && Math.abs(spStageHeight.velocity) < 0.2) {
    heightSettled.value = true;
  }
});

let morphToken = 0;
const spMorph = spring(1, (p) => {
  morphProgress.value = p;
  if (Math.abs(1 - p) < 0.005) {
    outgoingMode.value = null;
    morphProgress.value = 1;
  }
});

let resizeObserver: ResizeObserver | null = null;

const modeOptions = computed(() => [
  { value: 'personal', label: t('account.proPricing.modes.personal') },
  { value: 'selfHost', label: t('account.proPricing.modes.selfHost') }
]);

const personalPlans = computed(() => [
  {
    key: 'free',
    name: t('account.proPricing.personal.free.name'),
    badge: '',
    tagline: t('account.proPricing.personal.free.tagline'),
    price: t('account.proPricing.personal.free.price'),
    priceUnit: '',
    priceNote: t('account.proPricing.personal.free.priceNote'),
    cta: t('account.proPricing.personal.free.cta'),
    to: localePath('/ai/writing'),
    action: 'route' as const,
    recommended: false,
    inheritPrefix: '',
    features: [0, 1, 2, 3, 4].map((i) => t(`account.proPricing.personal.free.features.${i}`))
  },
  {
    key: 'byok',
    name: t('account.proPricing.personal.byok.name'),
    badge: t('account.proPricing.personal.byok.badge'),
    tagline: t('account.proPricing.personal.byok.tagline'),
    price: t('account.proPricing.personal.byok.price'),
    priceUnit: t('account.proPricing.personal.byok.priceUnit'),
    priceNote: t('account.proPricing.personal.byok.priceNote'),
    cta: t('account.proPricing.personal.byok.cta'),
    to: localePath('/account/ai-provider'),
    action: 'route' as const,
    recommended: true,
    inheritPrefix: t('account.proPricing.personal.byok.inheritPrefix'),
    features: [0, 1, 2, 3, 4].map((i) => t(`account.proPricing.personal.byok.features.${i}`))
  },
  {
    key: 'pro',
    name: t('account.proPricing.personal.pro.name'),
    badge: sandbox.value ? (zh.value ? '沙箱' : 'Sandbox') : t('account.proPricing.personal.pro.badge'),
    tagline: t('account.proPricing.personal.pro.tagline'),
    price: sandbox.value ? (zh.value ? '模拟体验' : 'Simulation') : t('account.proPricing.personal.pro.price'),
    priceUnit: '',
    priceNote: sandbox.value
      ? (zh.value ? '仅演示订阅流程，不会扣费或更改真实配额' : 'No charges or changes to live quotas')
      : t('account.proPricing.personal.pro.priceNote'),
    cta: sandbox.value ? (zh.value ? '管理模拟订阅' : 'Manage sandbox') : t('account.proPricing.personal.pro.cta'),
    to: sandbox.value ? localePath('/account/billing') : '#pro-live-usage',
    action: sandbox.value ? 'route' as const : 'scrollUsage' as const,
    recommended: false,
    inheritPrefix: sandbox.value ? (zh.value ? '沙箱内容' : 'Sandbox features') : t('account.proPricing.personal.pro.inheritPrefix'),
    features: sandbox.value ? [
      (zh.value ? '当前模拟套餐 · ' : 'Current sandbox plan · ') + sandbox.value.quota.plan,
      (zh.value ? '订阅周期（天） · ' : 'Period in days · ') + sandbox.value.periodDays,
      (zh.value ? '模拟 AI 单位/分钟 · ' : 'Simulated AI units/min · ') + sandbox.value.plans.Pro,
      zh.value ? '模拟发票与取消续费' : 'Sandbox invoices and renewal controls',
      zh.value ? '可继续使用 BYOK' : 'Keep using BYOK',
    ] : [0, 1, 2, 3, 4].map((i) => t(`account.proPricing.personal.pro.features.${i}`))
  }
]);

const selfHostPlans = computed(() => [
  {
    key: 'solo',
    name: t('account.proPricing.selfHost.solo.name'),
    badge: t('account.proPricing.selfHost.solo.badge'),
    tagline: t('account.proPricing.selfHost.solo.tagline'),
    price: t('account.proPricing.selfHost.solo.price'),
    priceNote: t('account.proPricing.selfHost.solo.priceNote'),
    cta: t('account.proPricing.selfHost.solo.cta'),
    href: REPO_URL,
    external: true,
    highlighted: false,
    inheritPrefix: '',
    features: [0, 1, 2, 3].map((i) => t(`account.proPricing.selfHost.solo.features.${i}`))
  },
  {
    key: 'community',
    name: t('account.proPricing.selfHost.community.name'),
    badge: t('account.proPricing.selfHost.community.badge'),
    tagline: t('account.proPricing.selfHost.community.tagline'),
    price: t('account.proPricing.selfHost.community.price'),
    priceNote: t('account.proPricing.selfHost.community.priceNote'),
    cta: t('account.proPricing.selfHost.community.cta'),
    href: localePath('/account/settings'),
    external: false,
    highlighted: true,
    inheritPrefix: t('account.proPricing.selfHost.community.inheritPrefix'),
    features: [0, 1, 2, 3].map((i) => t(`account.proPricing.selfHost.community.features.${i}`))
  }
]);

const faqOpenIndex = ref<number | null>(0);
const faqItems = computed(() =>
  [0, 1, 2, 3, 4].map((i) => ({
    q: t(`account.proPricing.faq.items.${i}.q`),
    a: t(`account.proPricing.faq.items.${i}.a`)
  }))
);

function toggleFaq(index: number) {
  faqOpenIndex.value = faqOpenIndex.value === index ? null : index;
}

function scrollToLiveUsage() {
  if (!import.meta.client) return;
  const target = document.getElementById('pro-live-usage');
  if (!target) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
}

watch(activeMode, (next, prev) => {
  if (next === prev) return;
  const currentH = stageRef.value?.offsetHeight ?? activePanelRef.value?.offsetHeight ?? 0;
  if (currentH > 0) {
    heightSettled.value = false;
    spStageHeight.snap(currentH);
  }
  outgoingMode.value = prev;
  renderedMode.value = next;
  transitionDir.value = next === 'selfHost' ? 1 : -1;
  morphToken++;
  const token = morphToken;

  void nextTick(() => {
    if (token !== morphToken) return;
    const nextH = activePanelRef.value?.offsetHeight ?? currentH;
    if (nextH > 0) {
      spStageHeight.to(nextH);
    }
    spMorph.snap(0);
    spMorph.to(1);
  });
});

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && activePanelRef.value) {
    resizeObserver = new ResizeObserver(() => {
      if (heightSettled.value && activePanelRef.value) {
        stageHeight.value = activePanelRef.value.offsetHeight;
      }
    });
    resizeObserver.observe(activePanelRef.value);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

const incomingStyle = computed(() => {
  if (!outgoingMode.value) return {};
  const p = morphProgress.value;
  const clamped = Math.max(0, Math.min(1, p));
  return {
    opacity: Math.min(1, Math.max(0, (clamped - 0.08) / 0.92)),
    transform: `translate3d(${(transitionDir.value * 18 * (1 - p)).toFixed(2)}px, 0, 0) scale(${(0.99 + 0.01 * p).toFixed(4)})`,
    filter: clamped < 0.98 ? `blur(${((1 - clamped) * 2).toFixed(2)}px)` : 'none'
  };
});

const outgoingStyle = computed(() => {
  const p = Math.max(0, Math.min(1, morphProgress.value));
  return {
    opacity: Math.max(0, 1 - p * 1.4),
    transform: `translate3d(${(-transitionDir.value * 16 * p).toFixed(2)}px, 0, 0) scale(${(1 - 0.01 * p).toFixed(4)})`,
    filter: `blur(${(p * 2).toFixed(2)}px)`
  };
});
</script>

<template>
  <div class="space-y-12 pb-8 sm:space-y-16">
    <!-- Editorial Header + Mode Switcher -->
    <section class="space-y-6">
      <div class="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
        <div class="space-y-2">
          <h2 class="font-editorial text-[32px] font-medium leading-[1.15] tracking-[-0.02em] text-foreground sm:text-[40px]">
            {{ t('account.proPricing.title') }}
          </h2>
          <p class="max-w-2xl text-[15px] leading-relaxed text-muted-foreground">
            {{ t('account.proPricing.subtitle') }}
          </p>
        </div>

        <div class="flex flex-col items-start gap-2 sm:items-end">
          <SpringSegmentedControl
            v-model="activeMode"
            :options="modeOptions"
            :aria-label="t('account.proPricing.modeAriaLabel')"
          />
          <NuxtLink
            :to="localePath('/account/appearance')"
            class="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
          >
            <SlidersHorizontal class="size-3" aria-hidden="true" />
            <span>{{ t('account.proPricing.motionLink') }}</span>
          </NuxtLink>
        </div>
      </div>

      <!-- Fluid Height & Shared-Axis Spring Morph Stage -->
      <div
        ref="stageRef"
        class="relative overflow-hidden will-change-[height]"
        :style="{ height: !heightSettled && stageHeight !== null ? `${stageHeight.toFixed(2)}px` : 'auto' }"
      >
        <!-- Outgoing ghost layer during cross-slide -->
        <div
          v-if="outgoingMode"
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 top-0 will-change-transform"
          :style="outgoingStyle"
        >
          <div
            v-if="outgoingMode === 'personal'"
            class="grid overflow-hidden rounded-lg border border-border bg-background divide-y divide-border lg:grid-cols-3 lg:divide-x lg:divide-y-0"
          >
            <div
              v-for="plan in personalPlans"
              :key="`out-${plan.key}`"
              class="flex flex-col p-6"
              :class="plan.recommended ? 'bg-muted/35' : ''"
            >
              <div class="flex items-center justify-between gap-2">
                <h3 class="font-editorial text-[22px] font-medium leading-[1.25] tracking-[-0.01em] text-foreground">
                  {{ plan.name }}
                </h3>
                <span
                  v-if="plan.badge"
                  class="rounded-full border border-border px-2.5 py-0.5 text-xs font-medium"
                  :class="plan.recommended ? 'bg-background text-foreground' : 'text-muted-foreground'"
                >
                  {{ plan.badge }}
                </span>
              </div>
              <p class="mt-2 min-h-[2.5rem] text-[13px] leading-relaxed text-muted-foreground">
                {{ plan.tagline }}
              </p>
              <div class="mt-4 flex min-h-[2.375rem] items-baseline gap-1.5 tabular-nums">
                <span class="text-[28px] font-semibold leading-[1.1] tracking-[-0.025em] text-foreground">
                  {{ plan.price }}
                </span>
                <span v-if="plan.priceUnit" class="text-[13px] text-muted-foreground">
                  {{ plan.priceUnit }}
                </span>
              </div>
              <p class="mt-1.5 text-xs text-muted-foreground">{{ plan.priceNote }}</p>
              <div class="mt-6">
                <span
                  class="inline-flex h-9 w-full items-center justify-center rounded-md text-sm font-medium"
                  :class="plan.recommended ? 'bg-primary text-primary-foreground' : 'border border-border bg-background text-foreground'"
                >
                  {{ plan.cta }}
                </span>
              </div>
              <div class="mt-6 flex-1 border-t border-border pt-6">
                <p v-if="plan.inheritPrefix" class="mb-3 text-xs font-medium text-foreground">
                  {{ plan.inheritPrefix }}
                </p>
                <ul class="space-y-3 text-[13px] leading-snug text-muted-foreground">
                  <li v-for="(feature, idx) in plan.features" :key="idx" class="flex items-start gap-2">
                    <Check class="mt-0.5 size-3.5 shrink-0 stroke-[1.75]" aria-hidden="true" />
                    <span>{{ feature }}</span>
                  </li>
                </ul>
              </div>
            </div>
          </div>

          <div
            v-else
            class="grid overflow-hidden rounded-lg border border-border bg-background divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0"
          >
            <div
              v-for="plan in selfHostPlans"
              :key="`out-${plan.key}`"
              class="flex flex-col p-6"
              :class="plan.highlighted ? 'bg-muted/35' : ''"
            >
              <div class="flex items-center justify-between gap-2">
                <h3 class="font-editorial text-[22px] font-medium leading-[1.25] tracking-[-0.01em] text-foreground">
                  {{ plan.name }}
                </h3>
                <span class="rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                  {{ plan.badge }}
                </span>
              </div>
              <p class="mt-2 min-h-[2.5rem] text-[13px] leading-relaxed text-muted-foreground">{{ plan.tagline }}</p>
              <div class="mt-4 text-[28px] font-semibold leading-[1.1] tracking-[-0.025em] text-foreground tabular-nums">
                {{ plan.price }}
              </div>
              <p class="mt-1.5 text-xs text-muted-foreground">{{ plan.priceNote }}</p>
              <div class="mt-6">
                <span
                  class="inline-flex h-9 w-full items-center justify-center rounded-md text-sm font-medium"
                  :class="plan.external ? 'bg-primary text-primary-foreground' : 'border border-border bg-background text-foreground'"
                >
                  {{ plan.cta }}
                </span>
              </div>
              <div class="mt-6 flex-1 border-t border-border pt-6">
                <p v-if="plan.inheritPrefix" class="mb-3 text-xs font-medium text-foreground">
                  {{ plan.inheritPrefix }}
                </p>
                <ul class="space-y-3 text-[13px] leading-snug text-muted-foreground">
                  <li v-for="(feature, idx) in plan.features" :key="idx" class="flex items-start gap-2">
                    <Check class="mt-0.5 size-3.5 shrink-0 stroke-[1.75]" aria-hidden="true" />
                    <span>{{ feature }}</span>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </div>

        <!-- Active interactive panel -->
        <div
          ref="activePanelRef"
          class="relative will-change-transform"
          :style="incomingStyle"
        >
          <!-- Mode 1: Personal (3-column Vercel shared hairline grid) -->
          <div
            v-if="renderedMode === 'personal'"
            class="grid overflow-hidden rounded-lg border border-border bg-background divide-y divide-border lg:grid-cols-3 lg:divide-x lg:divide-y-0"
          >
            <article
              v-for="plan in personalPlans"
              :key="plan.key"
              class="flex flex-col p-6"
              :class="plan.recommended ? 'bg-muted/35' : ''"
            >
              <div class="flex items-center justify-between gap-2">
                <h3 class="font-editorial text-[22px] font-medium leading-[1.25] tracking-[-0.01em] text-foreground">
                  {{ plan.name }}
                </h3>
                <span
                  v-if="plan.badge"
                  class="rounded-full border border-border px-2.5 py-0.5 text-xs font-medium"
                  :class="plan.recommended ? 'bg-background text-foreground' : 'text-muted-foreground'"
                >
                  {{ plan.badge }}
                </span>
              </div>

              <p class="mt-2 min-h-[2.5rem] text-[13px] leading-relaxed text-muted-foreground">
                {{ plan.tagline }}
              </p>

              <div class="mt-4 flex min-h-[2.375rem] items-baseline gap-1.5 tabular-nums">
                <span
                  class="font-semibold leading-[1.1] tracking-[-0.025em] text-foreground"
                  :class="plan.key === 'pro' ? 'text-[26px]' : 'text-[32px]'"
                >
                  {{ plan.price }}
                </span>
                <span v-if="plan.priceUnit" class="text-[13px] text-muted-foreground">
                  {{ plan.priceUnit }}
                </span>
              </div>
              <p class="mt-1.5 min-h-[2.25rem] text-xs leading-relaxed text-muted-foreground">
                {{ plan.priceNote }}
              </p>

              <div class="mt-6">
                <Button
                  v-if="plan.action === 'route'"
                  :variant="plan.recommended ? 'default' : 'outline'"
                  class="w-full shadow-none"
                  as-child
                >
                  <NuxtLink :to="plan.to">
                    {{ plan.cta }}
                  </NuxtLink>
                </Button>
                <Button
                  v-else
                  variant="outline"
                  class="w-full shadow-none"
                  @click="scrollToLiveUsage"
                >
                  {{ plan.cta }}
                </Button>
              </div>

              <div class="mt-6 flex-1 border-t border-border pt-6">
                <p v-if="plan.inheritPrefix" class="mb-3 text-xs font-medium text-foreground">
                  {{ plan.inheritPrefix }}
                </p>
                <ul class="space-y-3 text-[13px] leading-snug text-muted-foreground">
                  <li
                    v-for="(feature, idx) in plan.features"
                    :key="idx"
                    class="flex items-start gap-2"
                  >
                    <Check
                      class="mt-0.5 size-3.5 shrink-0 stroke-[1.75]"
                      :class="plan.recommended ? 'text-foreground' : 'text-muted-foreground'"
                      aria-hidden="true"
                    />
                    <span :class="idx === 0 && plan.recommended ? 'font-medium text-foreground' : ''">
                      {{ feature }}
                    </span>
                  </li>
                </ul>
              </div>
            </article>
          </div>

          <!-- Mode 2: Self-Hosted (2-column shared hairline grid) -->
          <div
            v-else
            class="grid overflow-hidden rounded-lg border border-border bg-background divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0"
          >
            <article
              v-for="plan in selfHostPlans"
              :key="plan.key"
              class="flex flex-col p-6"
              :class="plan.highlighted ? 'bg-muted/35' : ''"
            >
              <div class="flex items-center justify-between gap-2">
                <h3 class="font-editorial text-[22px] font-medium leading-[1.25] tracking-[-0.01em] text-foreground">
                  {{ plan.name }}
                </h3>
                <span class="rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                  {{ plan.badge }}
                </span>
              </div>

              <p class="mt-2 min-h-[2.5rem] text-[13px] leading-relaxed text-muted-foreground">
                {{ plan.tagline }}
              </p>

              <div class="mt-4 flex min-h-[2.375rem] items-baseline gap-1.5 tabular-nums">
                <span class="text-[28px] font-semibold leading-[1.1] tracking-[-0.025em] text-foreground">
                  {{ plan.price }}
                </span>
              </div>
              <p class="mt-1.5 text-xs text-muted-foreground">
                {{ plan.priceNote }}
              </p>

              <div class="mt-6">
                <Button
                  v-if="plan.external"
                  variant="default"
                  class="w-full shadow-none"
                  as-child
                >
                  <a :href="plan.href" target="_blank" rel="noopener noreferrer">
                    <span>{{ plan.cta }}</span>
                    <ArrowUpRight class="size-3.5" aria-hidden="true" />
                  </a>
                </Button>
                <Button
                  v-else
                  variant="outline"
                  class="w-full shadow-none"
                  as-child
                >
                  <NuxtLink :to="plan.href">
                    {{ plan.cta }}
                  </NuxtLink>
                </Button>
              </div>

              <div class="mt-6 flex-1 border-t border-border pt-6">
                <p v-if="plan.inheritPrefix" class="mb-3 text-xs font-medium text-foreground">
                  {{ plan.inheritPrefix }}
                </p>
                <ul class="space-y-3 text-[13px] leading-snug text-muted-foreground">
                  <li
                    v-for="(feature, idx) in plan.features"
                    :key="idx"
                    class="flex items-start gap-2"
                  >
                    <Check
                      class="mt-0.5 size-3.5 shrink-0 stroke-[1.75] text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span>{{ feature }}</span>
                  </li>
                </ul>
              </div>
            </article>
          </div>
        </div>
      </div>
    </section>

    <!-- Live Real Usage & Export Ledger -->
    <ProLiveUsageLedger id="pro-live-usage" />

    <!-- Dual-Axis Magnetic Comparison Matrix -->
    <ProComparisonTable />

    <!-- Interruptible Spring FAQ Disclosure (No Outer Card) -->
    <section class="space-y-4">
      <h3 class="font-editorial text-[22px] font-medium leading-[1.25] tracking-[-0.015em] text-foreground sm:text-2xl">
        {{ t('account.proPricing.faq.title') }}
      </h3>
      <div class="divide-y divide-border border-y border-border">
        <SpringAccordionItem
          v-for="(item, index) in faqItems"
          :key="index"
          :question="item.q"
          :answer="item.a"
          :open="faqOpenIndex === index"
          @toggle="toggleFaq(index)"
        />
      </div>
    </section>
  </div>
</template>
