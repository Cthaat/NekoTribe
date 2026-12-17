<!--
  我的群组页（/groups/my）：
  以 mode: 'mine' 展示当前用户已加入或创建的群组列表，
  支持退出群组、新建群组、详情弹窗浏览、生成邀请链接以及群组设置管理与解散。
  数据流由 useGroupList 与 useGroupDetail 驱动，退群操作通过 auth.revision 隔离跨账号回调。
-->
<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import GroupList from '@/components/GroupList.vue';
import GroupDetailModal from '@/components/GroupDetailModal.vue';
import CreateGroupModal from '@/components/CreateGroupModal.vue';
import GroupManageModal from '@/components/GroupManageModal.vue';
import { authQueueFor } from '@/services/auth-request-queue';
import type {
  CreateGroupData,
  Group,
  GroupFiltersData
} from '@/types/groups';
const { t } = useAppLocale();
const auth = authQueueFor(useNuxtApp());

// 我的群组默认按最新排序且不设额外筛选条件
const filters = ref<GroupFiltersData>({
  search: '',
  privacy: 'all',
  category: 'all',
  sortBy: 'newest'
});

// 以 mine 模式绑定我的群组列表与群组详情弹窗 composable
const groupList = useGroupList({
  mode: 'mine',
  filters
});
const groupDetail = useGroupDetail();

const groups = groupList.groups;
const loading = groupList.loading;
const detailModalOpen = groupDetail.open;
const createModalOpen = ref(false);
const manageModalOpen = ref(false);
const manageGroup = ref<Group | null>(null);
const selectedGroup = groupDetail.selectedGroup;
const members = groupDetail.members;
const posts = groupDetail.posts;

// 挂载后首次拉取我的群组列表
onMounted(() => {
  void groupList.refresh();
});

// 详情弹窗受控关闭时清理内部选中群组与请求状态
watch(detailModalOpen, isOpen => {
  if (!isOpen) groupDetail.close();
});

// 退出指定群组：校验 auth.revision 防止切换账号后的过期回调误弹提示，若详情弹窗正展示该群则同步刷新
async function handleLeave(id: number): Promise<void> {
  const revision = auth.revision;
  try {
    await groupList.leave(id);
    if (revision !== auth.revision) return;
    if (selectedGroup.value?.id === id) void groupDetail.refresh();
    toast.success(t('groups.feedback.left'));
  } catch (error) {
    if (revision !== auth.revision) return;
    toast.error(t('groups.feedback.leaveFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  }
}

// 打开群组详情弹窗并加载成员与帖子摘要
async function handleViewDetail(group: Group): Promise<void> {
  await groupDetail.openGroup(group);
}

// 打开群组管理弹窗，优先从列表命中目标群组，回退至当前详情弹窗中的群组
function handleSettings(id: number): void {
  const group =
    groups.value.find(item => item.id === id) ??
    (selectedGroup.value?.id === id ? selectedGroup.value : null);
  if (!group) return;
  manageGroup.value = group;
  manageModalOpen.value = true;
}

// 手动刷新我的群组列表并反馈结果
async function handleRefresh(): Promise<void> {
  await groupList.refresh();
  toast.success(
    groupList.error.value
      ? t('groups.feedback.refreshFailed')
      : t('groups.feedback.refreshed')
  );
}

// 分页加载更多群组，到达末页时给出轻提示
async function handleLoadMore(): Promise<void> {
  if (!groupList.hasNext.value) {
    toast.info(t('groups.feedback.noMore'));
    return;
  }
  await groupList.loadMore();
}

// 打开新建群组弹窗
function handleCreate(): void {
  createModalOpen.value = true;
}

// 提交新建群组请求并提示创建结果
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

// 为目标群组生成邀请链接，依据是否自动复制成功给出对应提示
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

// 群组资料更新后同步修补列表、详情弹窗和管理弹窗中的群组对象引用
function handleGroupUpdated(group: Group): void {
  groupList.patchGroup(group.id, () => group);
  if (selectedGroup.value?.id === group.id) {
    selectedGroup.value = group;
  }
  if (manageGroup.value?.id === group.id) {
    manageGroup.value = group;
  }
}

// 群成员列表变更后刷新当前打开的详情弹窗
async function handleMembersUpdated(groupId: number): Promise<void> {
  if (selectedGroup.value?.id !== groupId) return;
  await groupDetail.refresh();
}

// 群组解散后关闭关联的管理/详情弹窗并刷新列表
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
  <div class="space-y-6">
    <!-- 群组列表 -->
    <GroupList
      :groups="groups"
      :loading="loading"
      :show-create-button="true"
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
