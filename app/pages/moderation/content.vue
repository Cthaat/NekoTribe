<!--
  内容审核工作台子页（/moderation/content）：
  聚合审核统计卡片、多维筛选器、待审内容分页列表、单条详情审核弹窗以及多选批量处置工作流。
  支持审核员对 pending/flagged 条目进行认领（claim）/释放（release）、通过/拒绝/标记及最多 100 条的批量处置，
  并通过 authQueueFor 修订号与 request 递增序号保障跨账号切换与并发筛选时的数据一致性。
-->
<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useNuxtApp } from '#app';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import { toast } from 'vue-sonner';
import ModerationStats from '@/components/ModerationStats.vue';
import ModerationFilters from '@/components/ModerationFilters.vue';
import ModerationList from '@/components/ModerationList.vue';
import ModerationDetailModal from '@/components/ModerationDetailModal.vue';
import type { ModerationTweet } from '@/components/ModerationCard.vue';
import type { ModerationStatsData } from '@/components/ModerationStats.vue';
import type { ModerationFiltersData } from '@/components/ModerationFilters.vue';
import {
  getModerationStats,
  listModerationContent,
  moderatePost
} from '@/services';
import type { ModerationStatsVM } from '@/types/moderation';
import { v2BulkModeratePosts } from '@/api/v2/moderation';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import AnimatedNumber from '@/components/motion/AnimatedNumber.vue';

const { t } = useAppLocale();
const queue = authQueueFor(useNuxtApp());
const account = usePreferenceStore();
// 锁定本页实例初始的认证修订号，配合 current() 在卸载或身份变更后立即隔离所有读写回调
const owner = queue.revision;
let disposed = false;
let request = 0;
const current = () => !disposed && !queue.isIdentityChanging && queue.revision === owner;

// 审核汇总指标与本地化平均处理耗时派生视图
const statsData = ref<ModerationStatsData>({
  pending: 0,
  approved: 0,
  rejected: 0,
  flagged: 0,
  todayProcessed: 0,
  avgProcessTime: '',
  openReports: 0,
  appealSuccessRate: 0
});

const rawStats = ref<ModerationStatsVM>({
  pending: 0,
  approved: 0,
  rejected: 0,
  flagged: 0,
  todayProcessed: 0,
  avgProcessMinutes: 0,
  openReports: 0,
  appealSuccessRate: 0
});

const localizedStatsData = computed<ModerationStatsData>(() => ({
  ...statsData.value,
  avgProcessTime: t('moderation.stats.minutes', {
    count: rawStats.value.avgProcessMinutes
  })
}));

const filters = ref<ModerationFiltersData>({
  search: '',
  status: 'all',
  priority: 'all',
  reportReason: 'all',
  dateRange: 'all',
  sortBy: 'newest'
});

const tweets = ref<ModerationTweet[]>([]);
const loading = ref(false);
const hasNext = ref(false);
const page = ref(1);
const pageSize = 10;

// 单条审核详情弹窗与批量处置状态（bulkNote 按 UTF-8 字节限制 1000 字节）
const detailModalOpen = ref(false);
const selectedTweet = ref<ModerationTweet | null>(null);
const applyingAction = ref(false);
const bulkActions = ['approve', 'reject', 'flag', 'remove', 'restore'] as const;
type BulkAction = typeof bulkActions[number];
const selectedIds = ref(new Set<number>());
const bulkOpen = ref(false);
const bulkAction = ref<BulkAction>('flag');
const bulkNote = ref('');
const bulkNoteTooLong = computed(() => new TextEncoder().encode(bulkNote.value.trim()).length > 1000);

// 清空批量勾选集合并关闭批量操作弹窗
function clearBulkSelection(): void {
  selectedIds.value.clear();
  bulkOpen.value = false;
  bulkNote.value = '';
}

// 切换单条帖子的批量选中态，仅允许勾选当前列表内存在的条目且单次上限 100 条
function toggleBulkSelection(id: number): void {
  if (!current() || loading.value || applyingAction.value || !tweets.value.some(tweet => tweet.id === id)) return;
  if (selectedIds.value.has(id)) selectedIds.value.delete(id);
  else if (selectedIds.value.size < 100) selectedIds.value.add(id);
}

// 打开批量处置弹窗并重置默认动作与备注
function openBulkDialog(): void {
  if (!current() || loading.value || applyingAction.value || !selectedIds.value.size) return;
  bulkAction.value = 'flag';
  bulkNote.value = '';
  bulkOpen.value = true;
}

// 提交批量审核请求：成功后清理多选并静默刷新统计卡片与内容列表
async function submitBulkAction(): Promise<void> {
  if (!current() || loading.value || applyingAction.value || !bulkOpen.value || bulkNoteTooLong.value) return;
  const ids = [...selectedIds.value];
  if (!ids.length) return;
  const note = bulkNote.value.trim();
  applyingAction.value = true;
  try {
    const result = await v2BulkModeratePosts({ post_ids: ids, action: bulkAction.value, ...(note ? { note } : {}) });
    if (!current()) return;
    clearBulkSelection();
    toast.success(t('moderation.bulk.processed', { count: result.processed_count }));
    await Promise.allSettled([loadStats(), loadContent(true, true)]);
  } catch (error) {
    if (current()) toast.error(t('moderation.feedback.actionFailed'), {
      description: error instanceof Error ? error.message : undefined
    });
  } finally {
    applyingAction.value = false;
  }
}

// 拉取顶部审核队列汇总指标
async function loadStats(): Promise<void> {
  if (!current()) return;
  const data = await getModerationStats();
  if (!current()) return;
  rawStats.value = data;
  statsData.value = {
    pending: rawStats.value.pending,
    approved: rawStats.value.approved,
    rejected: rawStats.value.rejected,
    flagged: rawStats.value.flagged,
    todayProcessed: rawStats.value.todayProcessed,
    avgProcessTime: '',
    openReports: rawStats.value.openReports,
    appealSuccessRate: rawStats.value.appealSuccessRate
  };
}

// 加载待审内容列表：reset=true 时重置到第 1 页并清空批量多选，keepRows=true 用于操作后的无闪烁刷新
async function loadContent(reset = true, keepRows = false): Promise<void> {
  if (!current() || (!reset && loading.value)) return;
  const revision = ++request;
  if (reset) {
    clearBulkSelection();
    if (!keepRows) tweets.value = [];
  }
  loading.value = true;
  try {
    const nextPage = reset ? 1 : page.value + 1;
    const result = await listModerationContent({
      q: filters.value.search,
      status: filters.value.status,
      priority: filters.value.priority,
      reason: filters.value.reportReason,
      dateRange: filters.value.dateRange,
      sort: filters.value.sortBy,
      page: nextPage,
      pageSize
    });
    if (!current() || revision !== request) return;
    tweets.value = reset
      ? result.items
      : [...tweets.value, ...result.items];
    page.value = result.page;
    hasNext.value = result.hasNext;
  } catch (error) {
    if (!current() || revision !== request) return;
    toast.error(t('moderation.feedback.loadFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    if (current() && revision === request) loading.value = false;
  }
}

// 并行刷新顶部统计数据与首屏待审列表
async function refreshAll(): Promise<void> {
  await Promise.all([loadStats(), loadContent(true)]);
}

// 执行单条帖子的审核动作或认领/释放：
// - claim/release 完成后静默全量重拉以同步指派人信息，遇 409 归属冲突时同样重拉列表
// - approve/reject/flag 完成后局部替换目标行并异步更新统计数据
async function applyPostAction(
  id: number,
  action: 'approve' | 'reject' | 'flag' | 'claim' | 'release',
  note = ''
): Promise<void> {
  if (!current() || applyingAction.value) return;
  applyingAction.value = true;
  try {
    const updated = await moderatePost(id, action, note);
    if (!current()) return;
    if (action === 'claim' || action === 'release') {
      toast.success(t(`moderation.assignment.${action}Done`));
      await Promise.allSettled([loadStats(), loadContent(true, true)]);
      return;
    }
    selectedIds.value.delete(id);
    const index = tweets.value.findIndex(tweet => tweet.id === id);
    if (index >= 0) tweets.value[index] = updated;
    if (selectedTweet.value?.id === id) {
      selectedTweet.value = updated;
      detailModalOpen.value = false;
    }
    void loadStats().catch(() => {});
    if (!current()) return;
    toast.success(
      t(
        action === 'approve'
          ? 'moderation.feedback.approved'
          : action === 'reject'
            ? 'moderation.feedback.rejected'
            : 'moderation.feedback.flagged'
      )
    );
  } catch (error) {
    if (!current()) return;
    toast.error(t('moderation.feedback.actionFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
    // 任务被其他审核员抢先认领或状态已变导致 409 冲突时，强制刷新列表同步最新归属
    if ((action === 'claim' || action === 'release') &&
        (error as { statusCode?: number } | null)?.statusCode === 409) {
      await loadContent(true);
    }
  } finally {
    applyingAction.value = false;
  }
}

const handleApprove = (id: number) => {
  void applyPostAction(id, 'approve');
};

// 列表快捷拒绝不直接提交，而是打开详情弹窗要求审核员确认并填写拒绝说明
const handleReject = (id: number) => {
  const item = tweets.value.find(tweet => tweet.id === id);
  if (current() && item) handleViewDetail(item);
};

const handleFlag = (id: number) => {
  void applyPostAction(id, 'flag');
};

// 校验认领/释放前置条件：仅允许操作 pending/flagged 条目；认领须当前未指派，释放须指派给当前审核员
function handleAssignment(id: number, action: 'claim' | 'release'): void {
  const item = tweets.value.find(tweet => tweet.id === id);
  const userId = account.preferences.user.id;
  if (!item || loading.value || !userId || !['pending', 'flagged'].includes(item.status)) return;
  if (action === 'claim' ? item.assignedTo : item.assignedTo?.id !== userId) return;
  void applyPostAction(id, action);
}

const handleViewDetail = (tweet: ModerationTweet) => {
  selectedTweet.value = tweet;
  detailModalOpen.value = true;
};

const handleDetailApprove = (id: number, note: string) => {
  void applyPostAction(id, 'approve', note);
};

const handleDetailReject = (id: number, note: string) => {
  void applyPostAction(id, 'reject', note);
};

const handleDetailFlag = (id: number, note: string) => {
  void applyPostAction(id, 'flag', note);
};

const handleRefresh = () => {
  void refreshAll().then(() => {
    toast.success(t('moderation.feedback.refreshed'));
  });
};

const handleLoadMore = () => {
  if (!hasNext.value) {
    toast.info(t('moderation.feedback.noMore'));
    return;
  }
  void loadContent(false);
};

const handleResetFilters = () => {
  toast.info(t('moderation.feedback.filtersReset'));
};

// 任意筛选字段变动时回到第 1 页重新查询待审内容
watch(
  filters,
  () => {
    void loadContent(true);
  },
  { deep: true }
);

// 订阅认证队列：当账号身份变更导致 current() 失效时，清空本页所有审核数据与弹窗状态
let unsubscribe: (() => void) | undefined;
onMounted(() => {
  unsubscribe = queue.subscribe(() => {
    if (current()) return;
    request++;
    clearBulkSelection();
    tweets.value = [];
    selectedTweet.value = null;
    detailModalOpen.value = false;
    loading.value = false;
    hasNext.value = false;
    rawStats.value = {
      pending: 0, approved: 0, rejected: 0, flagged: 0, todayProcessed: 0,
      avgProcessMinutes: 0, openReports: 0, appealSuccessRate: 0
    };
    statsData.value = {...rawStats.value,avgProcessTime:''};
  });
  void refreshAll();
});
onUnmounted(() => {
  disposed = true;
  unsubscribe?.();
});
</script>

<template>
  <div class="grid gap-3.5">
    <ModerationStats :stats="localizedStatsData" />

    <ModerationFilters
      v-model="filters"
      @reset="handleResetFilters"
    />

    <ModerationList
      :tweets="tweets"
      :loading="loading"
      :has-next="hasNext"
      :selected-ids="selectedIds"
      :selection-disabled="applyingAction"
      :reviewer-id="account.preferences.user.id"
      @toggle-selection="toggleBulkSelection"
      @assignment="handleAssignment"
      @approve="handleApprove"
      @reject="handleReject"
      @flag="handleFlag"
      @view-detail="handleViewDetail"
      @refresh="handleRefresh"
      @load-more="handleLoadMore"
    />

    <!-- 底部多选批量操作浮动 HUD（仅在有勾选项时平滑浮出） -->
    <Transition name="hud-pill">
      <div
        v-if="selectedIds.size"
        role="region"
        aria-live="polite"
        :aria-label="t('moderation.bulk.title')"
        data-testid="moderation-floating-hud"
        class="floating-context-hud fixed bottom-6 left-1/2 z-40 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2.5 px-3.5 py-2 text-sm"
      >
        <span class="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-primary/15 px-2 text-xs font-semibold tabular-nums text-primary">
          <AnimatedNumber :value="selectedIds.size" />
        </span>
        <Button
          size="sm"
          class="rounded-full tabular-nums"
          :disabled="loading || applyingAction"
          @click="openBulkDialog"
        >
          {{ t('moderation.bulk.selected', { count: selectedIds.size }) }}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          class="rounded-full"
          :disabled="applyingAction"
          @click="clearBulkSelection"
        >
          {{ t('common.cancel') }}
        </Button>
      </div>
    </Transition>

    <!-- 批量处置确认弹窗（选择动作与可选备注） -->
    <Dialog :open="bulkOpen" @update:open="value => { if (!applyingAction) bulkOpen = value }">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ t('moderation.bulk.title') }}</DialogTitle>
          <DialogDescription>{{ t('moderation.bulk.confirm', { count: selectedIds.size }) }}</DialogDescription>
        </DialogHeader>
        <label class="grid gap-2 text-sm">
          {{ t('moderation.bulk.action') }}
          <select v-model="bulkAction" :disabled="applyingAction" class="rounded-md border bg-background px-3 py-2">
            <option v-for="action in bulkActions" :key="action" :value="action">{{ t(`moderation.bulk.${action}`) }}</option>
          </select>
        </label>
        <label class="grid gap-2 text-sm">
          {{ t('moderation.bulk.note') }}
          <Textarea v-model="bulkNote" :disabled="applyingAction" :aria-invalid="bulkNoteTooLong" />
          <span v-if="bulkNoteTooLong" class="text-destructive" role="alert">{{ t('moderation.bulk.noteTooLong') }}</span>
        </label>
        <DialogFooter>
          <Button variant="outline" :disabled="applyingAction" @click="bulkOpen = false">{{ t('common.cancel') }}</Button>
          <Button :disabled="applyingAction || bulkNoteTooLong" @click="submitBulkAction">{{ t('moderation.bulk.title') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- 单条内容审核详情与批注弹窗 -->
    <ModerationDetailModal
      v-model:open="detailModalOpen"
      :tweet="selectedTweet"
      @approve="handleDetailApprove"
      @reject="handleDetailReject"
      @flag="handleDetailFlag"
    />
  </div>
</template>
