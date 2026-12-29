<script lang="ts">
export interface DailyChartPoint {
  day: string;
  date: number;
  posts: number;
  likes: number;
  comments: number;
  retweets: number;
  interaction: number;
  givenLikes: number;
  madeComments: number;
  outgoing: number;
  score: number;
}
export type Series<Key extends string> = Record<Key, { label: string; color: string }>;
</script>

<script setup lang="ts">
import { computed, useId } from 'vue';
import { useMediaQuery } from '@vueuse/core';
import OverAllPanelTrends from './OverAllPanelTrends.vue';
import OverAllPanelDetails from './OverAllPanelDetails.vue';
import type { ChartConfig } from '@/components/ui/chart';
import {
  Activity,
  CalendarDays,
  FileText,
  Heart,
  MessageSquare,
  Send,
  Sparkles,
  TrendingUp
} from 'lucide-vue-next';
import { useAnimatedNumber } from '~/composables/useAnimatedNumber';
import type { UserDailyAnalyticsVM } from '@/types/users';

const { t, locale } = useAppLocale();

interface UserAnalyticsData {
  totalTweets: number;
  tweetsThisWeek: number;
  totalLikesReceived: number;
  avgLikesPerTweet: number;
  totalLikesGiven: number;
  totalCommentsMade: number;
  engagementScore: number;
}

const props = withDefaults(
  defineProps<{
    userAnalytics: UserAnalyticsData;
    dailyAnalytics?: UserDailyAnalyticsVM[];
    dailyReady?: boolean;
    summaryOnly?: boolean;
  }>(),
  {
    dailyAnalytics: () => [],
    dailyReady: true
  }
);

function chartText(
  key: string,
  zhFallback: string,
  enFallback: string
): string {
  const value = t(key);
  if (value !== key) return value;
  return locale.value === 'en' ? enFallback : zhFallback;
}

const totalTweets = computed(
  () => props.userAnalytics.totalTweets
);
const animatedTotalTweets = useAnimatedNumber(totalTweets);

const totalLikesReceived = computed(
  () => props.userAnalytics.totalLikesReceived
);
const animatedTotalLikesReceived = useAnimatedNumber(
  totalLikesReceived
);

const avgLikesPerTweet = computed(
  () => props.userAnalytics.avgLikesPerTweet
);
const animatedAvgLikesPerTweet = useAnimatedNumber(
  avgLikesPerTweet,
  { duration: 2000 }
);

const engagementScore = computed(
  () => props.userAnalytics.engagementScore
);
const animatedEngagementScore =
  useAnimatedNumber(engagementScore);

const totalLikesGiven = computed(
  () => props.userAnalytics.totalLikesGiven
);
const animatedTotalLikesGiven = useAnimatedNumber(
  totalLikesGiven,
  { duration: 1000 }
);

const totalCommentsMade = computed(
  () => props.userAnalytics.totalCommentsMade
);
const animatedTotalCommentsMade = useAnimatedNumber(
  totalCommentsMade,
  { duration: 1200 }
);

const formatNumber = (num: number): string => {
  if (num >= 1000) {
    return `${(num / 1000).toFixed(1)}k`;
  }
  return num.toString();
};

const dailyInteraction = (row: UserDailyAnalyticsVM): number =>
  row.likesReceived +
  row.commentsReceived +
  row.retweetsReceived;

const hasAggregateData = computed(() =>
  [
    props.userAnalytics.totalTweets,
    props.userAnalytics.tweetsThisWeek,
    props.userAnalytics.totalLikesReceived,
    props.userAnalytics.totalLikesGiven,
    props.userAnalytics.totalCommentsMade,
    props.userAnalytics.engagementScore
  ].some(value => value > 0)
);

const normalizedDailyAnalytics = computed(() =>
  props.dailyAnalytics.filter(row => row.day)
);

const fallbackChartData = computed<DailyChartPoint[]>(() => {
  if (!hasAggregateData.value) return [];
  const today = new Date().toISOString().slice(0, 10);
  return [
    {
      day: today,
      date: new Date(`${today}T00:00:00`).getTime(),
      posts:
        props.userAnalytics.tweetsThisWeek ||
        props.userAnalytics.totalTweets,
      likes: props.userAnalytics.totalLikesReceived,
      comments: 0,
      retweets: 0,
      interaction: props.userAnalytics.totalLikesReceived,
      givenLikes: props.userAnalytics.totalLikesGiven,
      madeComments: props.userAnalytics.totalCommentsMade,
      outgoing:
        props.userAnalytics.totalLikesGiven +
        props.userAnalytics.totalCommentsMade,
      score: props.userAnalytics.engagementScore
    }
  ];
});

const chartData = computed<DailyChartPoint[]>(() => {
  if (normalizedDailyAnalytics.value.length === 0) {
    return fallbackChartData.value;
  }

  return normalizedDailyAnalytics.value.map(row => ({
    day: row.day,
    date: new Date(`${row.day}T00:00:00`).getTime(),
    posts: row.postsCount,
    likes: row.likesReceived,
    comments: row.commentsReceived,
    retweets: row.retweetsReceived,
    interaction: dailyInteraction(row),
    givenLikes: row.likesGiven,
    madeComments: row.commentsMade,
    outgoing: row.likesGiven + row.commentsMade,
    score: row.engagementScore
  }));
});

const chartConfig = computed(
  () =>
    ({
      posts: {
        label: chartText(
          'account.overview.overallPanel.chartPosts',
          '发帖',
          'Posts'
        ),
        color: 'var(--chart-1)'
      },
      likes: {
        label: chartText(
          'account.overview.overallPanel.chartLikes',
          '获赞',
          'Likes'
        ),
        color: 'var(--chart-2)'
      },
      comments: {
        label: chartText(
          'account.overview.overallPanel.chartComments',
          '评论',
          'Comments'
        ),
        color: 'var(--chart-3)'
      },
      retweets: {
        label: chartText(
          'account.overview.overallPanel.chartRetweets',
          '转发',
          'Retweets'
        ),
        color: 'var(--chart-5)'
      },
      interaction: {
        label: chartText(
          'account.overview.overallPanel.chartInteraction',
          '互动',
          'Engagement'
        ),
        color: 'var(--chart-4)'
      }
    }) satisfies ChartConfig
);

const receivedChartConfig = computed(
  () =>
    ({
      likes: chartConfig.value.likes,
      comments: chartConfig.value.comments,
      retweets: chartConfig.value.retweets
    }) satisfies ChartConfig
);

const outgoingChartConfig = computed(
  () =>
    ({
      givenLikes: {
        label: chartText(
          'account.overview.overallPanel.chartGivenLikes',
          '送出赞',
          'Likes Given'
        ),
        color: 'var(--chart-2)'
      },
      madeComments: {
        label: chartText(
          'account.overview.overallPanel.chartMadeComments',
          '发出评论',
          'Comments Made'
        ),
        color: 'var(--chart-4)'
      }
    }) satisfies ChartConfig
);

const scoreChartConfig = computed(
  () =>
    ({
      score: {
        label: chartText(
          'account.overview.overallPanel.chartScore',
          '互动分',
          'Score'
        ),
        color: 'var(--chart-1)'
      }
    }) satisfies ChartConfig
);

const compositionChartConfig = computed(
  () =>
    ({
      posts: chartConfig.value.posts,
      received: {
        label: chartText(
          'account.overview.overallPanel.chartReceived',
          '收获互动',
          'Received'
        ),
        color: 'var(--chart-2)'
      },
      outgoing: {
        label: chartText(
          'account.overview.overallPanel.chartOutgoing',
          '发出互动',
          'Outgoing'
        ),
        color: 'var(--chart-4)'
      },
      score: scoreChartConfig.value.score
    }) satisfies ChartConfig
);

const formatChartDay = (value: number | Date): string =>
  new Intl.DateTimeFormat(locale.value, {
    month: '2-digit',
    day: '2-digit'
  }).format(value instanceof Date ? value : new Date(value));

const panelId = useId();
const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
const tableId = panelId + '-data';
</script>

<template>
  <div role="group" :aria-label="t('account.overview.title')" class="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
    <section :aria-labelledby="panelId + '-posts'"
      class="rounded-xl border border-border bg-card p-5 shadow-xs transition-[border-color,box-shadow] hover:border-foreground/15 sm:p-6"
    >
      <header class="mb-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
          >
            <FileText class="h-4 w-4" />
          </div>
          <h3 :id="panelId + '-posts'" class="text-sm font-medium text-muted-foreground">
            {{ t('account.overview.overallPanel.totalTweets') }}
          </h3>
        </div>
        <TrendingUp class="h-4 w-4 text-[var(--ink-tertiary)]" />
      </header>
      <div class="text-2xl font-semibold tracking-tight tabular-nums">
        {{ animatedTotalTweets.toFixed(0) }}
      </div>
      <p
        class="mt-3 flex items-center gap-1.5 text-[11px] text-[var(--ink-tertiary)]"
      >
        <CalendarDays class="h-3 w-3" />
        <span class="tabular-nums">
          {{ t('account.overview.overallPanel.tweetsThisWeek') }}
          {{ userAnalytics.tweetsThisWeek }}
          {{ t('account.overview.overallPanel.tweetsPiece') }}
        </span>
      </p>
    </section>

    <section :aria-labelledby="panelId + '-likes'"
      class="rounded-xl border border-border bg-card p-5 shadow-xs transition-[border-color,box-shadow] hover:border-foreground/15 sm:p-6"
    >
      <header class="mb-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
          >
            <Heart class="h-4 w-4" />
          </div>
          <h3 :id="panelId + '-likes'" class="text-sm font-medium text-muted-foreground">
            {{
              t('account.overview.overallPanel.likesReceived')
            }}
          </h3>
        </div>
        <Sparkles class="h-4 w-4 text-[var(--ink-tertiary)]" />
      </header>
      <div class="text-2xl font-semibold tracking-tight tabular-nums">
        {{
          formatNumber(
            Number(animatedTotalLikesReceived.toFixed(0))
          )
        }}
      </div>
      <p
        class="mt-3 flex items-center gap-1.5 text-[11px] text-[var(--ink-tertiary)]"
      >
        <Sparkles class="h-3 w-3" />
        <span class="tabular-nums">
          {{ t('account.overview.overallPanel.avgLikesPerTweet') }}
          {{ animatedAvgLikesPerTweet.toFixed(1) }}
          {{ t('account.overview.overallPanel.likesPiece') }}
        </span>
      </p>
    </section>

    <section :aria-labelledby="panelId + '-score'"
      class="rounded-xl border border-border bg-card p-5 shadow-xs transition-[border-color,box-shadow] hover:border-foreground/15 sm:p-6"
    >
      <header class="mb-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-foreground"
          >
            <Activity class="h-4 w-4" />
          </div>
          <h3 :id="panelId + '-score'" class="text-sm font-medium text-muted-foreground">
            {{
              t('account.overview.overallPanel.engagementScore')
            }}
          </h3>
        </div>
        <TrendingUp class="h-4 w-4 text-[var(--ink-tertiary)]" />
      </header>
      <div class="text-2xl font-semibold tracking-tight tabular-nums">
        {{ animatedEngagementScore.toFixed(0) }}
      </div>
      <p class="mt-3 text-[11px] text-[var(--ink-tertiary)]">
        {{
          t(
            'account.overview.overallPanel.engagementScoreDescription'
          )
        }}
      </p>
    </section>

    <template v-if="!summaryOnly">
      <section :aria-labelledby="panelId + '-outgoing'"
        class="rounded-xl border border-border bg-card p-5 shadow-xs sm:p-6 lg:col-span-3"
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
                t(
                  'account.overview.overallPanel.outgoingInteractions'
                )
              }}
            </h3>
          </div>
        </header>
        <div class="grid gap-3 sm:grid-cols-2">
          <div
            class="flex items-center gap-3 rounded-lg border border-border/60 bg-muted/25 p-3.5"
          >
            <div
              class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background text-foreground"
            >
              <Heart class="h-4 w-4" />
            </div>
            <div class="min-w-0">
              <div
                class="text-lg font-semibold tracking-tight tabular-nums"
              >
                {{ animatedTotalLikesGiven.toFixed(0) }}
              </div>
              <div class="text-[11px] text-muted-foreground">
                {{ t('account.overview.overallPanel.likesGiven') }}
              </div>
            </div>
          </div>
          <div
            class="flex items-center gap-3 rounded-lg border border-border/60 bg-muted/25 p-3.5"
          >
            <div
              class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background text-foreground"
            >
              <MessageSquare class="h-4 w-4" />
            </div>
            <div class="min-w-0">
              <div
                class="text-lg font-semibold tracking-tight tabular-nums"
              >
                {{ animatedTotalCommentsMade.toFixed(0) }}
              </div>
              <div class="text-[11px] text-muted-foreground">
                {{
                  t('account.overview.overallPanel.commentsMade')
                }}
              </div>
            </div>
          </div>
        </div>
      </section>

      <slot name="daily-controls" />
      <template v-if="dailyReady">
        <OverAllPanelTrends
          :chart-data="chartData"
          :chart-config="chartConfig"
          :received-chart-config="receivedChartConfig"
          :outgoing-chart-config="outgoingChartConfig"
          :score-chart-config="scoreChartConfig"
          :format-chart-day="formatChartDay"
          :table-id="tableId"
          :reduced-motion="reducedMotion"
        />
        <OverAllPanelDetails
          :chart-data="chartData"
          :composition-chart-config="compositionChartConfig"
          :format-chart-day="formatChartDay"
          :format-number="formatNumber"
          :table-id="tableId"
          :reduced-motion="reducedMotion"
        />
      </template>
    </template>
  </div>
</template>

<style scoped>
@media (prefers-reduced-motion: reduce) {
  section, section :deep(*) {
    transition: none !important;
    animation: none !important;
  }
}
</style>
