<script setup lang="ts">
import { computed, toRefs, useId } from 'vue';
import type { DailyChartPoint, Series } from './OverAllPanel.vue';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import { ChartContainer } from '@/components/ui/chart';
import { VisDonut, VisSingleContainer } from '@unovis/vue';
import { PieChart, Table2 as TableIcon } from 'lucide-vue-next';

const props = defineProps<{
  chartData: DailyChartPoint[];
  compositionChartConfig: Series<CompositionKey>;
  formatNumber: (num: number) => string;
  formatChartDay: (value: number | Date) => string;
  tableId: string;
  reducedMotion: boolean;
}>();
const { chartData, compositionChartConfig } = toRefs(props);
const { t } = useAppLocale();
const panelId = useId();

const totalPostsInRange = computed(() =>
  chartData.value.reduce((total, point) => total + point.posts, 0)
);
const totalReceivedInRange = computed(() =>
  chartData.value.reduce(
    (total, point) =>
      total + point.likes + point.comments + point.retweets,
    0
  )
);
const totalOutgoingInRange = computed(() =>
  chartData.value.reduce(
    (total, point) =>
      total + point.givenLikes + point.madeComments,
    0
  )
);
const totalScoreInRange = computed(() =>
  chartData.value.reduce((total, point) => total + point.score, 0)
);
const hasChartData = computed(() => chartData.value.length > 0);

type CompositionKey = 'posts' | 'received' | 'outgoing' | 'score';

interface CompositionPoint {
  key: CompositionKey;
  label: string;
  value: number;
  color: string;
}

const compositionData = computed<CompositionPoint[]>(() => [
  {
    key: 'posts',
    label: String(compositionChartConfig.value.posts.label),
    value: totalPostsInRange.value,
    color: String(compositionChartConfig.value.posts.color)
  },
  {
    key: 'received',
    label: String(compositionChartConfig.value.received.label),
    value: totalReceivedInRange.value,
    color: String(compositionChartConfig.value.received.color)
  },
  {
    key: 'outgoing',
    label: String(compositionChartConfig.value.outgoing.label),
    value: totalOutgoingInRange.value,
    color: String(compositionChartConfig.value.outgoing.color)
  },
  {
    key: 'score',
    label: String(compositionChartConfig.value.score.label),
    value: totalScoreInRange.value,
    color: String(compositionChartConfig.value.score.color)
  }
]);

const compositionTotal = computed(() =>
  compositionData.value.reduce(
    (total, item) => total + item.value,
    0
  )
);
const hasCompositionData = computed(
  () => compositionTotal.value > 0
);

const formatShare = (value: number): string => {
  if (!compositionTotal.value) return '0%';
  return `${Math.round((value / compositionTotal.value) * 100)}%`;
};
const compositionValue = (item: CompositionPoint): number =>
  item.value;
const compositionColor = (item: CompositionPoint): string =>
  item.color;

const tableRows = computed(() =>
  [...chartData.value].sort((a, b) => b.date - a.date)
);
</script>

<template>
  <section :aria-labelledby="panelId + '-composition'"
    class="rounded-xl border border-border bg-card p-5 shadow-xs sm:p-6 md:col-span-2 lg:col-span-3"
  >
    <header class="mb-4 flex items-start gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
      >
        <PieChart class="h-4 w-4" />
      </div>
      <div class="min-w-0 space-y-1">
        <h3 :id="panelId + '-composition'" class="text-base font-semibold tracking-tight">
          {{
            t(
              'account.overview.overallPanel.compositionTitle'
            )
          }}
        </h3>
        <p class="text-xs text-muted-foreground">
          {{
            t(
              'account.overview.overallPanel.compositionDescription'
            )
          }}
        </p>
      </div>
    </header>
    <div
      v-if="!hasCompositionData"
      class="flex h-64 items-center justify-center rounded-xl border border-border/70 bg-muted/20 text-sm text-muted-foreground"
    >
      {{ t('account.overview.overallPanel.noTrendData') }}
    </div>
    <div
      v-else
      class="grid gap-4 rounded-lg border border-border/60 bg-muted/15 p-4 lg:grid-cols-[minmax(14rem,18rem)_1fr]"
    >
      <ChartContainer
        aria-hidden="true"
        :config="compositionChartConfig"
        class="h-56 w-full"
      >
        <VisSingleContainer :duration="reducedMotion ? 0 : undefined" :data="compositionData">
          <VisDonut
            :value="compositionValue"
            :color="compositionColor"
            :arc-width="32"
            :corner-radius="6"
            :pad-angle="0.025"
            :central-label="formatNumber(compositionTotal)"
            :central-sub-label="
              t(
                'account.overview.overallPanel.compositionTotal'
              )
            "
          />
        </VisSingleContainer>
      </ChartContainer>

      <div class="grid content-center gap-3 sm:grid-cols-2">
        <div
          v-for="item in compositionData"
          :key="item.key"
          class="rounded-xl bg-secondary/60 p-3.5"
        >
          <div class="flex items-center justify-between gap-3">
            <div class="flex min-w-0 items-center gap-2">
              <span
                class="h-2.5 w-2.5 shrink-0 rounded-sm"
                :style="{ backgroundColor: item.color }"
              />
              <span
                class="truncate text-xs text-muted-foreground"
              >
                {{ item.label }}
              </span>
            </div>
            <span
              class="text-[11px] tabular-nums text-muted-foreground"
            >
              {{ formatShare(item.value) }}
            </span>
          </div>
          <div
            class="mt-2 text-2xl font-semibold tracking-tight tabular-nums"
          >
            {{ formatNumber(item.value) }}
          </div>
        </div>
      </div>
    </div>
  </section>

  <section :aria-labelledby="panelId + '-table'"
    class="rounded-xl border border-border bg-card p-5 shadow-xs sm:p-6 md:col-span-2 lg:col-span-3"
  >
    <header class="mb-4 flex items-start gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
      >
        <TableIcon class="h-4 w-4" />
      </div>
      <div class="min-w-0 space-y-1">
        <h3 :id="panelId + '-table'" class="text-base font-semibold tracking-tight">
          {{
            t(
              'account.overview.overallPanel.dataTableTitle'
            )
          }}
        </h3>
        <p class="text-xs text-muted-foreground">
          {{
            t(
              'account.overview.overallPanel.dataTableDescription'
            )
          }}
        </p>
      </div>
    </header>
    <div
      v-if="!hasChartData"
      class="flex h-40 items-center justify-center rounded-xl border border-border/70 bg-muted/20 text-sm text-muted-foreground"
    >
      {{ t('account.overview.overallPanel.noTrendData') }}
    </div>
    <div
      v-else
      class="overflow-hidden rounded-lg border border-border/60"
    >
      <Table
        :id="tableId"
        tabindex="0"
        role="region"
        :aria-label="t('account.overview.overallPanel.dataTableTitle')"
      >
        <caption class="sr-only">{{ t('account.overview.overallPanel.dataTableTitle') }}</caption>
        <TableHeader>
          <TableRow class="bg-muted/30 hover:bg-muted/30">
            <TableHead scope="col"
              class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {{
                t('account.overview.overallPanel.tableDate')
              }}
            </TableHead>
            <TableHead scope="col"
              class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {{
                t('account.overview.overallPanel.tablePosts')
              }}
            </TableHead>
            <TableHead scope="col"
              class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {{
                t('account.overview.overallPanel.tableLikes')
              }}
            </TableHead>
            <TableHead scope="col"
              class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {{
                t(
                  'account.overview.overallPanel.tableComments'
                )
              }}
            </TableHead>
            <TableHead scope="col"
              class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {{
                t(
                  'account.overview.overallPanel.tableRetweets'
                )
              }}
            </TableHead>
            <TableHead scope="col"
              class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {{
                t(
                  'account.overview.overallPanel.tableOutgoing'
                )
              }}
            </TableHead>
            <TableHead scope="col"
              class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {{
                t('account.overview.overallPanel.tableScore')
              }}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow
            v-for="row in tableRows"
            :key="row.day"
          >
            <TableCell class="text-sm font-medium">
              {{ formatChartDay(row.date) }}
            </TableCell>
            <TableCell class="text-right text-sm tabular-nums">
              {{ formatNumber(row.posts) }}
            </TableCell>
            <TableCell class="text-right text-sm tabular-nums">
              {{ formatNumber(row.likes) }}
            </TableCell>
            <TableCell class="text-right text-sm tabular-nums">
              {{ formatNumber(row.comments) }}
            </TableCell>
            <TableCell class="text-right text-sm tabular-nums">
              {{ formatNumber(row.retweets) }}
              <span class="sr-only">{{ t('account.overview.overallPanel.chartInteraction') }} {{ row.interaction }}</span>
            </TableCell>
            <TableCell class="text-right text-sm tabular-nums">
              {{ formatNumber(row.outgoing) }}
              <span class="sr-only">
                {{ t('account.overview.overallPanel.likesGiven') }} {{ row.givenLikes }}
                {{ t('account.overview.overallPanel.commentsMade') }} {{ row.madeComments }}
              </span>
            </TableCell>
            <TableCell class="text-right text-sm tabular-nums">
              {{ formatNumber(row.score) }}
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  </section>
</template>

<style scoped>
[role="region"]:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}
</style>
