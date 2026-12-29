<script setup lang="ts">
import { computed, toRefs, useId } from 'vue';
import type { DailyChartPoint, Series } from './OverAllPanel.vue';
import {
  ChartContainer,
  ChartCrosshair,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  componentToString
} from '@/components/ui/chart';
import {
  VisAxis,
  VisArea,
  VisGroupedBar,
  VisLine,
  VisStackedBar,
  VisXYContainer
} from '@unovis/vue';
import { Activity, BarChart3, LineChart, Send } from 'lucide-vue-next';

const props = defineProps<{
  chartData: DailyChartPoint[];
  chartConfig: Series<'posts' | 'likes' | 'comments' | 'retweets' | 'interaction'>;
  receivedChartConfig: Series<'likes' | 'comments' | 'retweets'>;
  outgoingChartConfig: Series<'givenLikes' | 'madeComments'>;
  scoreChartConfig: Series<'score'>;
  formatChartDay: (value: number | Date) => string;
  tableId: string;
  reducedMotion: boolean;
}>();
const { chartData, chartConfig, receivedChartConfig, outgoingChartConfig, scoreChartConfig } = toRefs(props);
const { t } = useAppLocale();
const panelId = useId();
const hasChartData = computed(() => chartData.value.length > 0);

const chartColors = computed(() => [
  chartConfig.value.posts.color,
  chartConfig.value.likes.color,
  chartConfig.value.comments.color,
  chartConfig.value.interaction.color
]);

const chartX = (point: DailyChartPoint): number => point.date;
const chartY = [
  (point: DailyChartPoint) => point.posts,
  (point: DailyChartPoint) => point.likes,
  (point: DailyChartPoint) => point.comments,
  (point: DailyChartPoint) => point.interaction
];
const receivedChartY = [
  (point: DailyChartPoint) => point.likes,
  (point: DailyChartPoint) => point.comments,
  (point: DailyChartPoint) => point.retweets
];
const outgoingChartY = [
  (point: DailyChartPoint) => point.givenLikes,
  (point: DailyChartPoint) => point.madeComments
];
const scoreChartY = (point: DailyChartPoint): number => point.score;

const receivedChartColors = computed(() => [
  receivedChartConfig.value.likes.color,
  receivedChartConfig.value.comments.color,
  receivedChartConfig.value.retweets.color
]);
const outgoingChartColors = computed(() => [
  outgoingChartConfig.value.givenLikes.color,
  outgoingChartConfig.value.madeComments.color
]);

const chartTooltipTemplate = componentToString(
  chartConfig.value,
  ChartTooltipContent,
  { labelFormatter: props.formatChartDay }
);
const receivedTooltipTemplate = componentToString(
  receivedChartConfig.value,
  ChartTooltipContent,
  { labelFormatter: props.formatChartDay }
);
const outgoingTooltipTemplate = componentToString(
  outgoingChartConfig.value,
  ChartTooltipContent,
  { labelFormatter: props.formatChartDay }
);
const scoreTooltipTemplate = componentToString(
  scoreChartConfig.value,
  ChartTooltipContent,
  { labelFormatter: props.formatChartDay }
);

</script>

<template>
  <section :aria-labelledby="panelId + '-trend'"
    class="rounded-xl border border-border bg-card p-5 shadow-xs sm:p-6 md:col-span-2 lg:col-span-3"
  >
    <header class="mb-4 flex items-start gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
      >
        <LineChart class="h-4 w-4" />
      </div>
      <div class="min-w-0 space-y-1">
        <h3 :id="panelId + '-trend'" class="text-base font-semibold tracking-tight">
          {{ t('account.overview.overallPanel.dailyTrend') }}
        </h3>
        <p class="text-xs text-muted-foreground">
          {{
            t(
              'account.overview.overallPanel.dailyTrendDescription'
            )
          }}
        </p>
      </div>
    </header>
    <div
      v-if="!hasChartData"
      class="flex h-56 items-center justify-center rounded-xl border border-border/70 bg-muted/20 text-sm text-muted-foreground"
    >
      {{ t('account.overview.overallPanel.noTrendData') }}
    </div>
    <div
      v-else
      class="overflow-hidden rounded-lg border border-border/60 bg-muted/15 p-3"
    >
      <ChartContainer
        role="img"
        :aria-labelledby="panelId + '-trend'"
        :aria-details="tableId"
        :config="chartConfig"
        :cursor="true"
        class="h-72 w-full"
      >
        <VisXYContainer
          :duration="reducedMotion ? 0 : undefined"
          :data="chartData"
          :y-domain="[0, undefined]"
        >
          <VisLine
            :x="chartX"
            :y="chartY"
            :color="chartColors"
            :line-width="2.5"
          />
          <VisAxis
            type="x"
            :num-ticks="Math.min(6, chartData.length)"
            :tick-format="formatChartDay"
            :tick-line="false"
            :domain-line="false"
          />
          <VisAxis
            type="y"
            :grid-line="true"
            :tick-line="false"
            :domain-line="false"
          />
          <ChartTooltip />
          <ChartCrosshair
            :template="chartTooltipTemplate"
            :color="chartColors"
          />
        </VisXYContainer>
        <ChartLegendContent
          class="flex-wrap text-xs text-muted-foreground"
        />
      </ChartContainer>
    </div>
  </section>

  <section :aria-labelledby="panelId + '-received'"
    class="rounded-xl border border-border bg-card p-5 shadow-xs sm:p-6 md:col-span-2 lg:col-span-2"
  >
    <header class="mb-4 flex items-start gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
      >
        <BarChart3 class="h-4 w-4" />
      </div>
      <div class="min-w-0 space-y-1">
        <h3 :id="panelId + '-received'" class="text-base font-semibold tracking-tight">
          {{
            t(
              'account.overview.overallPanel.receivedBreakdown'
            )
          }}
        </h3>
        <p class="text-xs text-muted-foreground">
          {{
            t(
              'account.overview.overallPanel.receivedBreakdownDescription'
            )
          }}
        </p>
      </div>
    </header>
    <div
      v-if="!hasChartData"
      class="flex h-64 items-center justify-center rounded-xl border border-border/70 bg-muted/20 text-sm text-muted-foreground"
    >
      {{ t('account.overview.overallPanel.noTrendData') }}
    </div>
    <div
      v-else
      class="overflow-hidden rounded-lg border border-border/60 bg-muted/15 p-3"
    >
      <ChartContainer
        role="img"
        :aria-labelledby="panelId + '-received'"
        :aria-details="tableId"
        :config="receivedChartConfig"
        :cursor="true"
        class="h-64 w-full"
      >
        <VisXYContainer
          :duration="reducedMotion ? 0 : undefined"
          :data="chartData"
          :y-domain="[0, undefined]"
        >
          <VisStackedBar
            :x="chartX"
            :y="receivedChartY"
            :color="receivedChartColors"
            :bar-padding="0.12"
            :rounded-corners="4"
          />
          <VisAxis
            type="x"
            :num-ticks="Math.min(5, chartData.length)"
            :tick-format="formatChartDay"
            :tick-line="false"
            :domain-line="false"
          />
          <VisAxis
            type="y"
            :grid-line="true"
            :tick-line="false"
            :domain-line="false"
          />
          <ChartTooltip />
          <ChartCrosshair
            :template="receivedTooltipTemplate"
            :color="receivedChartColors"
          />
        </VisXYContainer>
        <ChartLegendContent
          class="flex-wrap text-xs text-muted-foreground"
        />
      </ChartContainer>
    </div>
  </section>

  <section :aria-labelledby="panelId + '-outgoing'"
    class="rounded-xl border border-border bg-card p-5 shadow-xs sm:p-6 md:col-span-2 lg:col-span-1"
  >
    <header class="mb-4 flex items-start gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
      >
        <Send class="h-4 w-4" />
      </div>
      <div class="min-w-0 space-y-1">
        <h3 :id="panelId + '-outgoing'" class="text-base font-semibold tracking-tight">
          {{
            t('account.overview.overallPanel.outgoingTrend')
          }}
        </h3>
        <p class="text-xs text-muted-foreground">
          {{
            t(
              'account.overview.overallPanel.outgoingTrendDescription'
            )
          }}
        </p>
      </div>
    </header>
    <div
      v-if="!hasChartData"
      class="flex h-64 items-center justify-center rounded-xl border border-border/70 bg-muted/20 text-sm text-muted-foreground"
    >
      {{ t('account.overview.overallPanel.noTrendData') }}
    </div>
    <div
      v-else
      class="overflow-hidden rounded-lg border border-border/60 bg-muted/15 p-3"
    >
      <ChartContainer
        role="img"
        :aria-labelledby="panelId + '-outgoing'"
        :aria-details="tableId"
        :config="outgoingChartConfig"
        :cursor="true"
        class="h-64 w-full"
      >
        <VisXYContainer
          :duration="reducedMotion ? 0 : undefined"
          :data="chartData"
          :y-domain="[0, undefined]"
        >
          <VisGroupedBar
            :x="chartX"
            :y="outgoingChartY"
            :color="outgoingChartColors"
            :group-padding="0.16"
            :bar-padding="0.08"
            :rounded-corners="4"
          />
          <VisAxis
            type="x"
            :num-ticks="Math.min(5, chartData.length)"
            :tick-format="formatChartDay"
            :tick-line="false"
            :domain-line="false"
          />
          <VisAxis
            type="y"
            :grid-line="true"
            :tick-line="false"
            :domain-line="false"
          />
          <ChartTooltip />
          <ChartCrosshair
            :template="outgoingTooltipTemplate"
            :color="outgoingChartColors"
          />
        </VisXYContainer>
        <ChartLegendContent
          class="flex-wrap text-xs text-muted-foreground"
        />
      </ChartContainer>
    </div>
  </section>

  <section :aria-labelledby="panelId + '-score'"
    class="rounded-xl border border-border bg-card p-5 shadow-xs sm:p-6 md:col-span-2 lg:col-span-3"
  >
    <header class="mb-4 flex items-start gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
      >
        <Activity class="h-4 w-4" />
      </div>
      <div class="min-w-0 space-y-1">
        <h3 :id="panelId + '-score'" class="text-base font-semibold tracking-tight">
          {{ t('account.overview.overallPanel.scoreTrend') }}
        </h3>
        <p class="text-xs text-muted-foreground">
          {{
            t(
              'account.overview.overallPanel.scoreTrendDescription'
            )
          }}
        </p>
      </div>
    </header>
    <div
      v-if="!hasChartData"
      class="flex h-64 items-center justify-center rounded-xl border border-border/70 bg-muted/20 text-sm text-muted-foreground"
    >
      {{ t('account.overview.overallPanel.noTrendData') }}
    </div>
    <div
      v-else
      class="overflow-hidden rounded-lg border border-border/60 bg-muted/15 p-3"
    >
      <ChartContainer
        role="img"
        :aria-labelledby="panelId + '-score'"
        :aria-details="tableId"
        :config="scoreChartConfig"
        :cursor="true"
        class="h-56 w-full"
      >
        <VisXYContainer
          :duration="reducedMotion ? 0 : undefined"
          :data="chartData"
          :y-domain="[0, undefined]"
        >
          <VisArea
            :x="chartX"
            :y="scoreChartY"
            :color="scoreChartConfig.score.color"
            :line="true"
            :line-color="scoreChartConfig.score.color"
            :opacity="0.18"
          />
          <VisAxis
            type="x"
            :num-ticks="Math.min(5, chartData.length)"
            :tick-format="formatChartDay"
            :tick-line="false"
            :domain-line="false"
          />
          <VisAxis
            type="y"
            :grid-line="true"
            :tick-line="false"
            :domain-line="false"
          />
          <ChartTooltip />
          <ChartCrosshair
            :template="scoreTooltipTemplate"
            :color="scoreChartConfig.score.color"
          />
        </VisXYContainer>
        <ChartLegendContent
          class="flex-wrap text-xs text-muted-foreground"
        />
      </ChartContainer>
    </div>
  </section>

</template>
