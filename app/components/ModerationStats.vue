<!--
  内容审核工作台核心指标统计卡片组（ModerationStats）。
  以响应式定义列表（dl）展示 8 项审核状态与效能指标（待审、通过、驳回、标记、今日已处理、平均耗时、未关闭举报、申诉成功率），
  对缺省可选指标自动兜底并对数值进行本地化千分位格式化。
-->
<script setup lang="ts">
import { computed } from 'vue';

/** 审核工作台统计面板入参结构 */
export interface ModerationStatsData {
  pending: number;
  approved: number;
  rejected: number;
  flagged: number;
  todayProcessed: number;
  avgProcessTime: string;
  openReports?: number;
  appealSuccessRate?: number;
}

const props = withDefaults(
  defineProps<{
    stats: ModerationStatsData;
  }>(),
  {
    stats: () => ({
      pending: 0,
      approved: 0,
      rejected: 0,
      flagged: 0,
      todayProcessed: 0,
      avgProcessTime: '',
      openReports: 0,
      appealSuccessRate: 0
    })
  }
);

const { t } = useAppLocale();

/** 将原始统计数据映射为 8 张有序指标卡片，处理平均耗时与可选字段的空值兜底 */
const statsCards = computed(() => [
  {
    title: t('moderation.stats.pending'),
    value: props.stats.pending
  },
  {
    title: t('moderation.stats.approved'),
    value: props.stats.approved
  },
  {
    title: t('moderation.stats.rejected'),
    value: props.stats.rejected
  },
  {
    title: t('moderation.stats.flagged'),
    value: props.stats.flagged
  },
  {
    title: t('moderation.stats.todayProcessed'),
    value: props.stats.todayProcessed
  },
  {
    title: t('moderation.stats.avgProcessTime'),
    value:
      props.stats.avgProcessTime ||
      t('moderation.stats.zeroMinutes')
  },
  {
    title: t('moderation.stats.openReports'),
    value: props.stats.openReports ?? 0
  },
  {
    title: t('moderation.stats.appealSuccessRate'),
    value: `${props.stats.appealSuccessRate ?? 0}%`
  }
]);
</script>

<template>
  <dl class="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
    <div
      v-for="stat in statsCards"
      :key="stat.title"
      class="min-w-0 rounded-2xl bg-card px-3.5 py-2.5"
    >
      <dt class="text-[11px] font-medium leading-tight text-muted-foreground">
        {{ stat.title }}
      </dt>
      <dd class="mt-0.5 min-w-0 wrap-anywhere text-lg leading-tight font-semibold tabular-nums">
        {{ typeof stat.value === 'number' ? stat.value.toLocaleString() : stat.value }}
      </dd>
    </div>
  </dl>
</template>
