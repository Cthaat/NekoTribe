<!--
  账号数据分析总览面板组件（OverAllPanel）。
  顶部以数字递增动画展示核心聚合 KPI（总发帖、总获赞、互动分）；
  非 summaryOnly 模式下额外展示发出互动统计与 daily-controls 插槽，并在 dailyReady 就绪后借助 Unovis 渲染
  每日趋势折线图、收获互动堆叠柱图、发出互动分组柱图、互动分面积图、互动构成环形图及按日期倒序的明细表。
-->
<script setup lang="ts">
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import type { ChartConfig } from '@/components/ui/chart';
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
  VisDonut,
  VisGroupedBar,
  VisLine,
  VisSingleContainer,
  VisStackedBar,
  VisXYContainer
} from '@unovis/vue';
import {
  Activity,
  BarChart3,
  CalendarDays,
  FileText,
  Heart,
  LineChart,
  MessageSquare,
  PieChart,
  Table2 as TableIcon,
  Send,
  Sparkles,
  TrendingUp
} from 'lucide-vue-next';
import { useAnimatedNumber } from '~/composables/useAnimatedNumber';
import type { UserDailyAnalyticsVM } from '@/types/users';

const { t, locale } = useAppLocale();

/** 用户账号聚合统计指标入参 */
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

/** 读取图表本地化文案；若对应 i18n 键尚未配置，按当前语言回退中/英文默认文案以避免展示原始键名 */
function chartText(
  key: string,
  zhFallback: string,
  enFallback: string
): string {
  const value = t(key);
  if (value !== key) return value;
  return locale.value === 'en' ? enFallback : zhFallback;
}

// 顶栏及发出互动卡片的平滑过渡动画数值绑定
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

/** 将大于等于 1000 的统计数值缩写为带一位小数的 k 单位，适配紧凑卡片与表格单元格 */
const formatNumber = (num: number): string => {
  if (num >= 1000) {
    return `${(num / 1000).toFixed(1)}k`;
  }
  return num.toString();
};

/** 归一化后的单日图表与表格数据点结构 */
interface DailyChartPoint {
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

/** 计算单日收获互动总量（获赞 + 收到评论 + 收到转发） */
const dailyInteraction = (row: UserDailyAnalyticsVM): number =>
  row.likesReceived +
  row.commentsReceived +
  row.retweetsReceived;

/** 判断账号是否存在任意非零聚合指标，用于决定无每日明细时是否合成单日兜底数据点 */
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

// 过滤掉缺少日期键的异常行，避免生成 NaN 时间戳破坏 X 轴坐标计算
const normalizedDailyAnalytics = computed(() =>
  props.dailyAnalytics.filter(row => row.day)
);

/** 当每日明细为空但存在汇总数据时，以当日日期构建单点降级序列，防止图表大面积空白 */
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

/** 供全部趋势图、柱图、面积图与明细表共享的统一时序数据集 */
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

// 汇总当前时间区间内四大维度总量，供下方互动构成环形图与占比卡片使用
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

/** 以下 5 组 ChartConfig 分别定义各 Unovis 图表的系列名称与主题色彩变量 */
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

const chartColors = computed(() => [
  chartConfig.value.posts.color,
  chartConfig.value.likes.color,
  chartConfig.value.comments.color,
  chartConfig.value.interaction.color
]);

// Unovis XY 图表坐标存取器（X 轴为时间戳，各 Y 轴序列对应不同分析维度）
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

/** 按当前语言环境将坐标时间戳格式化为两位月/日标签，复用于 X 轴刻度、悬浮提示与表格日期列 */
const formatChartDay = (value: number | Date): string =>
  new Intl.DateTimeFormat(locale.value, {
    month: '2-digit',
    day: '2-digit'
  }).format(value instanceof Date ? value : new Date(value));

// 将 Vue ChartTooltipContent 组件编译为 Unovis Crosshair 所需的 HTML 字符串模板函数
const chartTooltipTemplate = componentToString(
  chartConfig.value,
  ChartTooltipContent,
  { labelFormatter: formatChartDay }
);
const receivedTooltipTemplate = componentToString(
  receivedChartConfig.value,
  ChartTooltipContent,
  { labelFormatter: formatChartDay }
);
const outgoingTooltipTemplate = componentToString(
  outgoingChartConfig.value,
  ChartTooltipContent,
  { labelFormatter: formatChartDay }
);
const scoreTooltipTemplate = componentToString(
  scoreChartConfig.value,
  ChartTooltipContent,
  { labelFormatter: formatChartDay }
);

/** 互动构成环形图的四个统计维度及数据点结构 */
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

/** 计算单个构成维度在总量中的整数百分比（总量为 0 时兜底返回 0%） */
const formatShare = (value: number): string => {
  if (!compositionTotal.value) return '0%';
  return `${Math.round((value / compositionTotal.value) * 100)}%`;
};
const compositionValue = (item: CompositionPoint): number =>
  item.value;
const compositionColor = (item: CompositionPoint): string =>
  item.color;

/** 每日数据明细表按日期倒序展示，不直接原地修改 chartData */
const tableRows = computed(() =>
  [...chartData.value].sort((a, b) => b.date - a.date)
);
</script>

<template>
  <div class="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
    <!-- 顶部核心聚合 KPI 卡片：总发帖、总获赞与综合互动分 -->
    <section
      class="rounded-[20px] bg-secondary/55 p-5 transition-colors hover:bg-secondary/75 sm:p-6"
    >
      <header class="mb-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
          >
            <FileText class="h-4 w-4" />
          </div>
          <h3 class="text-sm font-medium text-muted-foreground">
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
        <span>
          {{ t('account.overview.overallPanel.tweetsThisWeek') }}
          {{ userAnalytics.tweetsThisWeek }}
          {{ t('account.overview.overallPanel.tweetsPiece') }}
        </span>
      </p>
    </section>

    <section
      class="rounded-[20px] bg-secondary/55 p-5 transition-colors hover:bg-secondary/75 sm:p-6"
    >
      <header class="mb-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
          >
            <Heart class="h-4 w-4" />
          </div>
          <h3 class="text-sm font-medium text-muted-foreground">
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
        <span>
          {{ t('account.overview.overallPanel.avgLikesPerTweet') }}
          {{ animatedAvgLikesPerTweet.toFixed(1) }}
          {{ t('account.overview.overallPanel.likesPiece') }}
        </span>
      </p>
    </section>

    <section
      class="rounded-[20px] bg-secondary/55 p-5 transition-colors hover:bg-secondary/75 sm:p-6"
    >
      <header class="mb-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
          >
            <Activity class="h-4 w-4" />
          </div>
          <h3 class="text-sm font-medium text-muted-foreground">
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

    <!-- 完整模式下展示发出互动统计及按日细分的图表与明细表 -->
    <template v-if="!summaryOnly">
    <section
      class="rounded-[20px] bg-secondary/45 p-5 sm:p-6 lg:col-span-3"
    >
      <header class="mb-4 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
        >
          <Send class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h3 class="text-base font-semibold tracking-tight">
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
          class="flex items-center gap-3 rounded-xl bg-card p-3.5"
        >
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground"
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
          class="flex items-center gap-3 rounded-xl bg-card p-3.5"
        >
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground"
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

    <!-- 时间筛选控件插槽；dailyReady 就绪后按顺序渲染 5 组图表与每日明细表 -->
    <slot name="daily-controls" />
    <template v-if="dailyReady">
    <section
      class="rounded-[20px] bg-secondary/45 p-5 sm:p-6 md:col-span-2 lg:col-span-3"
    >
      <header class="mb-4 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
        >
          <LineChart class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h3 class="text-base font-semibold tracking-tight">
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
        class="flex h-56 items-center justify-center rounded-xl bg-card text-sm text-muted-foreground"
      >
        {{ t('account.overview.overallPanel.noTrendData') }}
      </div>
      <div
        v-else
        class="overflow-hidden rounded-xl bg-card p-3"
      >
        <ChartContainer
          :config="chartConfig"
          :cursor="true"
          class="h-72 w-full"
        >
          <VisXYContainer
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

    <section
      class="rounded-[20px] bg-secondary/45 p-5 sm:p-6 md:col-span-2 lg:col-span-2"
    >
      <header class="mb-4 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
        >
          <BarChart3 class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h3 class="text-base font-semibold tracking-tight">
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
        class="flex h-64 items-center justify-center rounded-xl bg-card text-sm text-muted-foreground"
      >
        {{ t('account.overview.overallPanel.noTrendData') }}
      </div>
      <div
        v-else
        class="overflow-hidden rounded-xl bg-card p-3"
      >
        <ChartContainer
          :config="receivedChartConfig"
          :cursor="true"
          class="h-64 w-full"
        >
          <VisXYContainer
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

    <section
      class="rounded-[20px] bg-secondary/45 p-5 sm:p-6 md:col-span-2 lg:col-span-1"
    >
      <header class="mb-4 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
        >
          <Send class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h3 class="text-base font-semibold tracking-tight">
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
        class="flex h-64 items-center justify-center rounded-xl bg-card text-sm text-muted-foreground"
      >
        {{ t('account.overview.overallPanel.noTrendData') }}
      </div>
      <div
        v-else
        class="overflow-hidden rounded-xl bg-card p-3"
      >
        <ChartContainer
          :config="outgoingChartConfig"
          :cursor="true"
          class="h-64 w-full"
        >
          <VisXYContainer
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

    <section
      class="rounded-[20px] bg-secondary/45 p-5 sm:p-6 md:col-span-2 lg:col-span-3"
    >
      <header class="mb-4 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
        >
          <Activity class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h3 class="text-base font-semibold tracking-tight">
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
        class="flex h-64 items-center justify-center rounded-xl bg-card text-sm text-muted-foreground"
      >
        {{ t('account.overview.overallPanel.noTrendData') }}
      </div>
      <div
        v-else
        class="overflow-hidden rounded-xl bg-card p-3"
      >
        <ChartContainer
          :config="scoreChartConfig"
          :cursor="true"
          class="h-56 w-full"
        >
          <VisXYContainer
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

    <section
      class="rounded-[20px] bg-secondary/45 p-5 sm:p-6 md:col-span-2 lg:col-span-3"
    >
      <header class="mb-4 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
        >
          <PieChart class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h3 class="text-base font-semibold tracking-tight">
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
        class="flex h-64 items-center justify-center rounded-xl bg-card text-sm text-muted-foreground"
      >
        {{ t('account.overview.overallPanel.noTrendData') }}
      </div>
      <div
        v-else
        class="grid gap-4 rounded-xl bg-card p-4 lg:grid-cols-[minmax(14rem,18rem)_1fr]"
      >
        <ChartContainer
          :config="compositionChartConfig"
          class="h-56 w-full"
        >
          <VisSingleContainer :data="compositionData">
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

    <section
      class="rounded-[20px] bg-secondary/45 p-5 sm:p-6 md:col-span-2 lg:col-span-3"
    >
      <header class="mb-4 flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-card text-foreground"
        >
          <TableIcon class="h-4 w-4" />
        </div>
        <div class="min-w-0 space-y-1">
          <h3 class="text-base font-semibold tracking-tight">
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
        class="flex h-40 items-center justify-center rounded-xl bg-card text-sm text-muted-foreground"
      >
        {{ t('account.overview.overallPanel.noTrendData') }}
      </div>
      <div
        v-else
        class="overflow-hidden rounded-xl bg-card"
      >
        <Table>
          <TableHeader>
            <TableRow class="bg-muted/30 hover:bg-muted/30">
              <TableHead
                class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {{
                  t('account.overview.overallPanel.tableDate')
                }}
              </TableHead>
              <TableHead
                class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {{
                  t('account.overview.overallPanel.tablePosts')
                }}
              </TableHead>
              <TableHead
                class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {{
                  t('account.overview.overallPanel.tableLikes')
                }}
              </TableHead>
              <TableHead
                class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {{
                  t(
                    'account.overview.overallPanel.tableComments'
                  )
                }}
              </TableHead>
              <TableHead
                class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {{
                  t(
                    'account.overview.overallPanel.tableRetweets'
                  )
                }}
              </TableHead>
              <TableHead
                class="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground"
              >
                {{
                  t(
                    'account.overview.overallPanel.tableOutgoing'
                  )
                }}
              </TableHead>
              <TableHead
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
              </TableCell>
              <TableCell class="text-right text-sm tabular-nums">
                {{ formatNumber(row.outgoing) }}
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
    </template>
  </div>
</template>
