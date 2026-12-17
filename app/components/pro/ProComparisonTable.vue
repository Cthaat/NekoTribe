<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useSpringPhysics } from '@/composables/useSpringPhysics';

type ColKey = 'free' | 'byok' | 'pro';

const { t } = useAppLocale();
const { spring } = useSpringPhysics();

const activeCol = ref<ColKey>('byok');
const tableWrapRef = ref<HTMLElement | null>(null);
const headRefs = ref<Record<ColKey, HTMLElement | null>>({
  free: null,
  byok: null,
  pro: null
});

const colX = ref(0);
const colW = ref(0);
const colReady = ref(false);

const rowY = ref(0);
const rowH = ref(0);
const rowOpacity = ref(0);
let rowHovered = false;

const spColX = spring(0, (v) => {
  colX.value = v;
});
const spColW = spring(0, (v) => {
  colW.value = v;
});
const spRowY = spring(0, (v) => {
  rowY.value = v;
});
const spRowH = spring(0, (v) => {
  rowH.value = v;
});
const spRowOp = spring(0, (v) => {
  rowOpacity.value = v;
});

let resizeObserver: ResizeObserver | null = null;

const columns = computed<Array<{ key: ColKey; label: string }>>(() => [
  { key: 'free', label: t('account.proPricing.compare.colFree') },
  { key: 'byok', label: t('account.proPricing.compare.colByok') },
  { key: 'pro', label: t('account.proPricing.compare.colPro') }
]);

const groups = computed(() => [
  {
    key: 'writing',
    label: t('account.proPricing.compare.groups.writing.label'),
    rows: [0, 1, 2].map((i) => ({
      label: t(`account.proPricing.compare.groups.writing.rows.${i}.label`),
      free: t(`account.proPricing.compare.groups.writing.rows.${i}.free`),
      byok: t(`account.proPricing.compare.groups.writing.rows.${i}.byok`),
      pro: t(`account.proPricing.compare.groups.writing.rows.${i}.pro`)
    }))
  },
  {
    key: 'quota',
    label: t('account.proPricing.compare.groups.quota.label'),
    rows: [0, 1, 2].map((i) => ({
      label: t(`account.proPricing.compare.groups.quota.rows.${i}.label`),
      free: t(`account.proPricing.compare.groups.quota.rows.${i}.free`),
      byok: t(`account.proPricing.compare.groups.quota.rows.${i}.byok`),
      pro: t(`account.proPricing.compare.groups.quota.rows.${i}.pro`)
    }))
  },
  {
    key: 'privacy',
    label: t('account.proPricing.compare.groups.privacy.label'),
    rows: [0, 1, 2].map((i) => ({
      label: t(`account.proPricing.compare.groups.privacy.rows.${i}.label`),
      free: t(`account.proPricing.compare.groups.privacy.rows.${i}.free`),
      byok: t(`account.proPricing.compare.groups.privacy.rows.${i}.byok`),
      pro: t(`account.proPricing.compare.groups.privacy.rows.${i}.pro`)
    }))
  }
]);

function setHeadRef(key: ColKey, el: unknown) {
  headRefs.value[key] = el instanceof HTMLElement ? el : null;
}

function moveColumnRail(key: ColKey, instant = false) {
  activeCol.value = key;
  const wrap = tableWrapRef.value;
  const head = headRefs.value[key];
  if (!wrap || !head) return;
  const wrapRect = wrap.getBoundingClientRect();
  const headRect = head.getBoundingClientRect();
  const x = headRect.left - wrapRect.left;
  const w = headRect.width;
  if (w <= 0) return;

  if (instant || !colReady.value) {
    spColX.snap(x);
    spColW.snap(w);
    colReady.value = true;
  } else {
    spColX.to(x);
    spColW.to(w);
  }
}

function onRowEnter(event: MouseEvent) {
  const wrap = tableWrapRef.value;
  const row = event.currentTarget;
  if (!wrap || !(row instanceof HTMLElement)) return;
  const wrapRect = wrap.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const y = rowRect.top - wrapRect.top;
  if (!rowHovered) {
    spRowY.snap(y);
    spRowH.snap(rowRect.height);
    rowHovered = true;
  } else {
    spRowY.to(y);
    spRowH.to(rowRect.height);
  }
  spRowOp.to(1);
}

function onTableLeave() {
  rowHovered = false;
  spRowOp.to(0);
}

onMounted(() => {
  void nextTick(() => moveColumnRail(activeCol.value, true));
  if (typeof ResizeObserver !== 'undefined' && tableWrapRef.value) {
    resizeObserver = new ResizeObserver(() => moveColumnRail(activeCol.value, true));
    resizeObserver.observe(tableWrapRef.value);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <section class="space-y-4">
    <div class="space-y-1">
      <h3 class="font-editorial text-[22px] font-medium leading-[1.25] tracking-[-0.015em] text-foreground sm:text-2xl">
        {{ t('account.proPricing.compare.title') }}
      </h3>
      <p class="max-w-2xl text-sm leading-relaxed text-muted-foreground">
        {{ t('account.proPricing.compare.subtitle') }}
      </p>
    </div>

    <div class="overflow-x-auto rounded-lg border border-border bg-background">
      <div
        ref="tableWrapRef"
        data-pro-compare-table
        class="relative min-w-[520px] sm:min-w-[640px]"
        @mouseleave="onTableLeave"
        @pointerleave="onTableLeave"
      >
        <!-- Spring Magnetic Column Rail -->
        <div
          v-show="colReady"
          data-pro-col-rail
          aria-hidden="true"
          class="pointer-events-none absolute top-0 bottom-0 left-0 z-0 border-x border-foreground/10 bg-muted/40 will-change-transform"
          :style="{
            width: `${colW}px`,
            transform: `translate3d(${colX}px, 0, 0)`
          }"
        />

        <!-- Spring Magnetic Row Glide -->
        <div
          data-pro-row-rail
          aria-hidden="true"
          class="pointer-events-none absolute top-0 right-0 left-0 z-0 bg-foreground/[0.035] will-change-transform"
          :style="{
            height: `${rowH}px`,
            opacity: rowOpacity,
            transform: `translate3d(0, ${rowY}px, 0)`
          }"
        />

        <!-- Table Header -->
        <div class="relative z-10 grid grid-cols-[minmax(150px,1.35fr)_repeat(3,minmax(120px,1fr))] border-b border-border text-xs font-medium sm:grid-cols-[minmax(200px,1.5fr)_repeat(3,minmax(130px,1fr))]">
          <div class="px-5 py-3.5 text-muted-foreground">
            {{ t('account.proPricing.compare.featureCol') }}
          </div>
          <button
            v-for="col in columns"
            :key="col.key"
            :ref="(el) => setHeadRef(col.key, el)"
            type="button"
            class="cursor-pointer px-4 py-3.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            :class="activeCol === col.key ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'"
            :aria-pressed="activeCol === col.key"
            @click="moveColumnRail(col.key, false)"
          >
            {{ col.label }}
          </button>
        </div>

        <!-- Domain Groups -->
        <div
          v-for="group in groups"
          :key="group.key"
          class="relative z-10"
        >
          <div class="border-b border-border bg-muted/30 px-5 py-2.5 text-xs font-medium tracking-[0.02em] text-muted-foreground">
            {{ group.label }}
          </div>

          <div class="divide-y divide-border border-b border-border last:border-b-0">
            <div
              v-for="row in group.rows"
              :key="row.label"
              class="grid grid-cols-[minmax(150px,1.35fr)_repeat(3,minmax(120px,1fr))] text-[13px] leading-snug sm:grid-cols-[minmax(200px,1.5fr)_repeat(3,minmax(130px,1fr))]"
              @mouseenter="onRowEnter"
            >
              <div class="px-5 py-3.5 font-medium text-foreground">
                {{ row.label }}
              </div>
              <div
                class="px-4 py-3.5 tabular-nums transition-colors duration-150"
                :class="activeCol === 'free' ? 'font-medium text-foreground' : 'text-muted-foreground'"
              >
                {{ row.free }}
              </div>
              <div
                class="px-4 py-3.5 tabular-nums transition-colors duration-150"
                :class="activeCol === 'byok' ? 'font-medium text-foreground' : 'text-muted-foreground'"
              >
                {{ row.byok }}
              </div>
              <div
                class="px-4 py-3.5 tabular-nums transition-colors duration-150"
                :class="activeCol === 'pro' ? 'font-medium text-foreground' : 'text-muted-foreground'"
              >
                {{ row.pro }}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
