<!--
  群组发现与热门广场页（/groups/discover）：
  支持在“发现（含可折叠多维筛选与分页）”与“热门”双模式间切换，
  并通过 URL 查询参数 ?q= 和 ?slug= 联动全局搜索与群组详情弹窗深链。
  下游委托 useGroupList / useGroupDetail 管理数据流，协调详情、创建与管理三个弹窗间的状态同步。
-->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { SlidersHorizontal } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import GroupFilters from '@/components/GroupFilters.vue';
import GroupList from '@/components/GroupList.vue';
import GroupDetailModal from '@/components/GroupDetailModal.vue';
import CreateGroupModal from '@/components/CreateGroupModal.vue';
import GroupManageModal from '@/components/GroupManageModal.vue';
import { Button } from '@/components/ui/button';
import { authQueueFor } from '@/services/auth-request-queue';
import type {
  CreateGroupData,
  Group,
  GroupFiltersData
} from '@/types/groups';
const { t } = useAppLocale();
const auth = authQueueFor(useNuxtApp());
const route = useRoute();
const router = useRouter();
// 从路由查询参数解析深链 slug（打开对应群组详情弹窗）与搜索词 q（截断至 100 字符）
const linkedSlug = computed(() =>
  typeof route.query.slug === 'string' && route.query.slug.length > 0
    ? route.query.slug : null
);
const mode = ref<'discover' | 'popular'>('discover');

const linkedQuery = computed(() => typeof route.query.q === 'string' ? route.query.q.trim().slice(0, 100) : '');
// 发现模式下的多维筛选条件，默认按热度排序
const filters = ref<GroupFiltersData>({
  search: linkedQuery.value,
  privacy: 'all',
  category: 'all',
  sortBy: 'popular'
});

// 绑定群组列表与群组详情弹窗两个核心 composable
const groupList = useGroupList({
  mode,
  filters
});
const groupDetail = useGroupDetail();

const createModalOpen = ref(false);
const filtersOpen = ref(false);
// 判断是否存在偏离默认值的激活筛选条件，用于高亮筛选按钮红点
const hasActiveFilters = computed(
  () =>
    filters.value.search.trim().length > 0 ||
    filters.value.privacy !== 'all' ||
    filters.value.category !== 'all' ||
    filters.value.sortBy !== 'popular'
);
const manageModalOpen = ref(false);
const manageGroup = ref<Group | null>(null);
const groups = groupList.groups;
const loading = groupList.loading;
const detailModalOpen = groupDetail.open;
const selectedGroup = groupDetail.selectedGroup;
const members = groupDetail.members;
const posts = groupDetail.posts;

// 挂载后拉取首屏列表；若 URL 携带 slug 深链则自动拉起对应群组详情弹窗
onMounted(() => {
  void groupList.refresh();
  if (linkedSlug.value) void groupDetail.openGroupBySlug(linkedSlug.value);
});

// 监听路由 slug 查询参数变化，同步打开或关闭群组详情弹窗
watch(linkedSlug, (slug, previous) => {
  if (slug) void groupDetail.openGroupBySlug(slug);
  else if (previous) groupDetail.close();
});

// 外部搜索跳转携带 ?q= 时强制切回发现模式并更新搜索关键字
watch(linkedQuery, search => {
  mode.value = 'discover';
  filters.value.search = search;
});

// 模式或任意筛选字段变更时同步触发列表刷新（flush: 'sync' 避免额外延迟）
watch(
  [mode, filters],
  () => {
    void groupList.refresh();
  },
  { deep: true, flush: 'sync' }
);

// 详情弹窗受控关闭时清理内部详情数据与在途请求
watch(detailModalOpen, isOpen => {
  if (!isOpen) groupDetail.close();
});

// 加入群组：校验 auth.revision 防止切换账号后的过期回调误弹提示，若当前正展示该群详情则同步刷新
async function handleJoin(id: number): Promise<void> {
  const revision = auth.revision;
  try {
    const status = await groupList.join(id);
    if (revision !== auth.revision) return;
    if (selectedGroup.value?.id === id) void groupDetail.refresh();
    toast.success(
      status === 'active'
        ? t('groups.feedback.joined')
        : t('groups.feedback.joinRequested')
    );
  } catch (error) {
    if (revision !== auth.revision) return;
    toast.error(t('groups.feedback.joinFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  }
}

// 退出群组或取消待审批申请：先记录原 pending 状态以区分成功提示文案
async function handleLeave(id: number): Promise<void> {
  const revision = auth.revision;
  const pending = (selectedGroup.value?.id === id
    ? selectedGroup.value
    : groups.value.find(group => group.id === id))?.membershipStatus === 'pending';
  try {
    await groupList.leave(id);
    if (revision !== auth.revision) return;
    if (selectedGroup.value?.id === id) void groupDetail.refresh();
    toast.success(t(pending ? 'groups.feedback.requestCanceled' : 'groups.feedback.left'));
  } catch (error) {
    if (revision !== auth.revision) return;
    toast.error(t('groups.feedback.leaveFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  }
}

// 查看群组详情：存在 slug 时优先通过 router.replace 写入 query.slug（由 watcher 驱动打开），无 slug 时直接弹窗展示
async function handleViewDetail(group: Group): Promise<void> {
  if (group.slug && linkedSlug.value !== group.slug) {
    await router.replace({
      path: route.path,
      query: { ...route.query, slug: group.slug },
      hash: route.hash
    });
    return;
  }
  await groupDetail.openGroup(group);
}

// 打开群组管理弹窗，优先从列表查找目标群组，回退至当前详情弹窗中的群组
function handleSettings(id: number): void {
  const group =
    groups.value.find(item => item.id === id) ??
    (selectedGroup.value?.id === id ? selectedGroup.value : null);
  if (!group) return;
  manageGroup.value = group;
  manageModalOpen.value = true;
}

// 手动刷新当前群组列表并根据错误态反馈结果
async function handleRefresh(): Promise<void> {
  await groupList.refresh();
  toast.success(
    groupList.error.value
      ? t('groups.feedback.refreshFailed')
      : t('groups.feedback.refreshed')
  );
}

// 加载下一页群组列表，无更多数据时给出轻提示
async function handleLoadMore(): Promise<void> {
  if (!groupList.hasNext.value) {
    toast.info(t('groups.feedback.noMore'));
    return;
  }
  await groupList.loadMore();
}

// 打开创建群组弹窗
function handleCreate(): void {
  createModalOpen.value = true;
}

// 提交新建群组表单并提示创建结果
async function handleCreateSubmit(
  data: CreateGroupData
): Promise<void> {
  try {
    await groupList.create(data);
    toast.success(t('groups.feedback.created'));
  } catch (error) {
    toast.error(t('groups.feedback.createFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  }
}

// 筛选条件被重置后的用户提示回调
function handleResetFilters(): void {
  toast.info(t('groups.feedback.filtersReset'));
}

// 创建群组邀请链接（内部自动尝试复制），按是否拿到链接给出不同提示
async function handleInvite(id: number): Promise<void> {
  try {
    const inviteUrl = await groupDetail.createInvite(id);
    toast.success(
      inviteUrl
        ? t('groups.feedback.inviteCopied')
        : t('groups.feedback.inviteCreated')
    );
  } catch (error) {
    toast.error(t('groups.feedback.inviteFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  }
}

// 群组资料更新后同步修补列表、详情弹窗与管理弹窗引用；热门榜单模式需整表重拉以反映排序/展示变化
function handleGroupUpdated(group: Group): void {
  groupList.patchGroup(group.id, () => group);
  if (mode.value === 'popular') void groupList.refresh();
  if (selectedGroup.value?.id === group.id) {
    selectedGroup.value = group;
  }
  if (manageGroup.value?.id === group.id) {
    manageGroup.value = group;
  }
}

// 群成员变更（审批/移除/角色调整）后刷新当前打开的详情弹窗数据
async function handleMembersUpdated(groupId: number): Promise<void> {
  if (selectedGroup.value?.id !== groupId) return;
  await groupDetail.refresh();
}

// 群组被解散后关闭相关弹窗并刷新列表
async function handleGroupDeleted(groupId: number): Promise<void> {
  manageModalOpen.value = false;
  manageGroup.value = null;
  if (selectedGroup.value?.id === groupId) {
    detailModalOpen.value = false;
  }
  await groupList.refresh();
}
</script>

<template>
  <div class="space-y-5">
    <!-- 模式切换（发现 / 热门）与筛选面板折叠按钮 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="inline-flex rounded-full bg-secondary p-1">
        <button
          type="button"
          class="rounded-full px-4 py-1.5 text-sm transition-colors"
          :class="mode === 'discover' ? 'bg-card font-semibold text-foreground shadow-xs' : 'font-medium text-muted-foreground hover:text-foreground'"
          :aria-pressed="mode === 'discover'"
          @click="mode = 'discover'"
        >
          {{ t('groups.tabs.discover') }}
        </button>
        <button
          type="button"
          class="rounded-full px-4 py-1.5 text-sm transition-colors"
          :class="mode === 'popular' ? 'bg-card font-semibold text-foreground shadow-xs' : 'font-medium text-muted-foreground hover:text-foreground'"
          :aria-pressed="mode === 'popular'"
          @click="mode = 'popular'"
        >
          {{ t('groups.tabs.popular') }}
        </button>
      </div>

      <Button
        v-if="mode === 'discover'"
        variant="ghost"
        size="sm"
        class="pressable relative h-9 rounded-full bg-card px-4 font-medium shadow-[0_1px_3px_rgba(15,23,42,0.03)] hover:bg-secondary dark:shadow-none"
        :class="filtersOpen || hasActiveFilters ? 'bg-[var(--primary-soft)] text-primary' : ''"
        @click="filtersOpen = !filtersOpen"
      >
        <SlidersHorizontal class="h-3.5 w-3.5" />
        <span>{{ t('groups.filters.toggle') }}</span>
        <span
          v-if="hasActiveFilters"
          class="size-2 rounded-full bg-primary"
        />
      </Button>
    </div>

    <!-- 过滤器（可收起） -->
    <div
      v-if="mode === 'discover' && filtersOpen"
      class="rounded-[20px] bg-card p-4 shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition-all dark:shadow-none"
    >
      <GroupFilters
        v-model="filters"
        @reset="handleResetFilters"
      />
    </div>

    <!-- 群组列表 -->
    <GroupList
      :groups="groups"
      :loading="loading"
      :has-next="mode === 'discover' && groupList.hasNext.value"
      :show-create-button="true"
      @join="handleJoin"
      @leave="handleLeave"
      @view-detail="handleViewDetail"
      @settings="handleSettings"
      @refresh="handleRefresh"
      @load-more="handleLoadMore"
      @create="handleCreate"
    />

    <!-- 群组详情弹窗 -->
    <GroupDetailModal
      v-model:open="detailModalOpen"
      :group="selectedGroup"
      :loading="groupDetail.loading.value"
      :error="groupDetail.error.value"
      @retry="groupDetail.refresh"
      :members="members"
      :posts="posts"
      @join="handleJoin"
      @leave="handleLeave"
      @settings="handleSettings"
      @invite="handleInvite"
      @updated="handleGroupUpdated"
      @members-updated="handleMembersUpdated"
    />

    <!-- 创建群组弹窗 -->
    <CreateGroupModal
      v-model:open="createModalOpen"
      @create="handleCreateSubmit"
    />

    <!-- 群组管理弹窗 -->
    <GroupManageModal
      v-model:open="manageModalOpen"
      :group="manageGroup"
      @updated="handleGroupUpdated"
      @deleted="handleGroupDeleted"
    />
  </div>
</template>
