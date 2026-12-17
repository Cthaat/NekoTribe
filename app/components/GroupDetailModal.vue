<!--
  群组详情预览弹窗（GroupDetailModal）
  职责：以弹窗形式快速浏览群组概况（关于/帖子/成员三个页签），支持成员加入退出、群通知开关、成员角色与禁言管理，以及跳转至群独立详情页或帖子评论/举报页。
  上游/下游：由父页面传入 open、group、members、posts 及加载/错误态，调用 groups 服务执行通知设置与成员管理，并派发 updated / members-updated / retry 等事件回传父级刷新。
  关键不变量：拉取通知偏好使用 onCleanup 防竞态；切换通知采用乐观更新并支持失败回滚；memberActionKey 互斥锁防止成员管理操作并发重入；弹窗关闭时重置页签为 about。
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  Users,
  Settings,
  UserPlus,
  Bell,
  BellOff,
  Crown,
  Globe,
  Lock,
  Shield,
  Calendar,
  MessageSquare,
  ArrowUpRight
} from 'lucide-vue-next';
import {
  Dialog,
  DialogContent,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@/components/ui/tabs';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { toast } from 'vue-sonner';
import GroupMemberCard from './GroupMemberCard.vue';
import GroupPostCard from './GroupPostCard.vue';
import {
  canPublishGroupPost,
  changeGroupMemberRole,
  getGroup,
  getGroupNotificationPreference,
  groupMembershipAction,
  muteGroupMember,
  removeGroupMember,
  setGroupNotificationPreference,
  unmuteGroupMember
} from '@/services/groups';
import type {
  Group,
  GroupMember,
  GroupPost
} from '@/types/groups';
const { t, locale } = useAppLocale();
const localePath = useLocalePath();

const props = defineProps<{
  open: boolean;
  group: Group | null;
  members?: GroupMember[];
  posts?: GroupPost[];
  loading?: boolean;
  error?: string | null;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'join', id: number): void;
  (e: 'leave', id: number): void;
  (e: 'settings', id: number): void;
  (e: 'invite', id: number): void;
  (e: 'updated', group: Group): void;
  (e: 'members-updated', id: number): void;
  (e: 'retry'): void;
}>();

// 当前激活的详情页签（about / posts / members）
const activeTab = ref('about');
// 仅正式活跃成员允许邀请他人及配置群组通知偏好
const activeMember = computed(() => props.group?.membershipStatus === 'active');
const membershipAction = computed(() => props.group && groupMembershipAction(props.group));

// 群通知开关状态、加载/保存态，以及成员管理操作互斥锁（非空表示有操作在途）
const notificationsEnabled = ref(true);
const notificationLoading = ref(false);
const notificationSaving = ref(false);
const memberActionKey = ref<string | null>(null);

// 弹窗关闭后自动复位至“关于”页签，避免下次打开停留在旧群组的子页签
watch(
  () => props.open,
  isOpen => {
    if (!isOpen) {
      activeTab.value = 'about';
    }
  }
);

// 当弹窗打开且当前用户为目标群组的活跃成员时拉取通知偏好；通过 current 标记忽略过时异步响应
watch(
  () => [props.open, props.group?.id, activeMember.value] as const,
  async ([isOpen, groupId, isActive], _, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    notificationsEnabled.value = true;
    notificationLoading.value = false;
    if (!isOpen || !groupId || !isActive) {
      return;
    }
    notificationLoading.value = true;
    try {
      const preference =
        await getGroupNotificationPreference(groupId);
      if (current) notificationsEnabled.value = preference.is_enabled;
    } catch {
      // 拉取失败时降级为默认开启态，避免阻塞用户交互
      if (current) notificationsEnabled.value = true;
    } finally {
      if (current) notificationLoading.value = false;
    }
  },
  { immediate: true }
);

// 将群组隐私类型映射为对应图标组件
const getPrivacyIcon = (privacy: string) => {
  switch (privacy) {
    case 'public':
      return Globe;
    case 'private':
      return Lock;
    case 'secret':
      return Shield;
    default:
      return Globe;
  }
};

const getPrivacyText = (privacy: string) => {
  switch (privacy) {
    case 'public':
      return t('groups.filters.privacy.public');
    case 'private':
      return t('groups.filters.privacy.private');
    case 'secret':
      return t('groups.filters.privacy.secret');
    default:
      return t('groups.filters.privacy.public');
  }
};

const getCategoryText = (category: string) =>
  t(`groups.filters.category.${category}`);

// 根据当前语言环境格式化群组创建日期
const formatDate = (dateStr: string) => {
  const date = new Date(dateStr);
  return date.toLocaleDateString(
    locale.value === 'zh' ? 'zh-CN' : 'en-US',
    {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    }
  );
};

// 触发加入或退出群组事件，具体请求由外层列表/页面处理
const handleJoinLeave = () => {
  if (!props.group) return;
  if (membershipAction.value?.event === 'leave') {
    emit('leave', props.group.id);
  } else if (membershipAction.value?.event === 'join') {
    emit('join', props.group.id);
  }
};

// 切换群组消息通知开关：采用乐观更新提升响应手感，接口失败时回滚至切换前状态
const toggleNotifications = async () => {
  if (!props.group || notificationSaving.value) return;
  const previous = notificationsEnabled.value;
  const next = !previous;
  notificationsEnabled.value = next;
  notificationSaving.value = true;
  try {
    const preference = await setGroupNotificationPreference(
      props.group.id,
      next
    );
    notificationsEnabled.value = preference.is_enabled;
    toast.success(
      preference.is_enabled
        ? t('groups.notifications.enabled')
        : t('groups.notifications.disabled')
    );
  } catch (error) {
    notificationsEnabled.value = previous;
    toast.error(t('groups.notifications.updateFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    notificationSaving.value = false;
  }
};

const handleInvite = () => {
  if (props.group) {
    emit('invite', props.group.id);
  }
};

const handleSettings = () => {
  if (props.group) {
    emit('settings', props.group.id);
  }
};

const closeDialog = () => {
  emit('update:open', false);
};

// 点击群主或成员项时校验有效用户 ID，先关闭弹窗再跳转至对应用户主页
const openMemberProfile = (userId: number) => {
  if (!Number.isFinite(userId) || userId <= 0) return;
  closeDialog();
  void navigateTo(localePath(`/user/${userId}/profile`));
};

// 按成员记录 ID 查找成员实体，用于将子卡片事件转换为服务端所需的 userId
function findMember(memberId: number): GroupMember | null {
  return (
    props.members?.find(member => member.id === memberId) ?? null
  );
}

// 成员管理成功后通知父组件重载成员列表，并重新拉取群组聚合信息（如成员总数变化）
async function refreshGroupAfterMemberAction(): Promise<void> {
  if (!props.group) return;
  emit('members-updated', props.group.id);
  emit('updated', await getGroup(props.group.id));
}

// 统一封装成员管理操作：通过 memberActionKey 互斥防重入，并在完成后刷新群组与成员状态
async function runMemberAction(
  key: string,
  action: () => Promise<void>,
  successMessage: string
): Promise<void> {
  if (!props.group || memberActionKey.value) return;
  memberActionKey.value = key;
  try {
    await action();
    toast.success(successMessage);
    await refreshGroupAfterMemberAction();
  } catch (error) {
    toast.error(t('groups.manage.feedback.memberFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    memberActionKey.value = null;
  }
}

// 将普通成员提升为群管理员
function promoteMember(memberId: number): void {
  const member = findMember(memberId);
  if (!props.group || !member) return;
  void runMemberAction(
    `promote-${member.userId}`,
    () =>
      changeGroupMemberRole(
        props.group?.id ?? 0,
        member.userId,
        'admin'
      ),
    t('groups.member.feedback.promoted')
  );
}

// 将群管理员降级为普通成员
function demoteMember(memberId: number): void {
  const member = findMember(memberId);
  if (!props.group || !member) return;
  void runMemberAction(
    `demote-${member.userId}`,
    () =>
      changeGroupMemberRole(
        props.group?.id ?? 0,
        member.userId,
        'member'
      ),
    t('groups.member.feedback.demoted')
  );
}

// 快捷禁言指定成员（默认时长 24 小时并附带默认禁言原因）
function muteMember(memberId: number): void {
  const member = findMember(memberId);
  if (!props.group || !member) return;
  void runMemberAction(
    `mute-${member.userId}`,
    () =>
      muteGroupMember(
        props.group?.id ?? 0,
        member.userId,
        24,
        t('groups.manage.defaultMuteReason')
      ),
    t('groups.member.feedback.muted')
  );
}

// 解除指定成员的禁言状态
function unmuteMember(memberId: number): void {
  const member = findMember(memberId);
  if (!props.group || !member) return;
  void runMemberAction(
    `unmute-${member.userId}`,
    () =>
      unmuteGroupMember(
        props.group?.id ?? 0,
        member.userId
      ),
    t('groups.member.feedback.unmuted')
  );
}

// 将指定成员移出当前群组
function removeMember(memberId: number): void {
  const member = findMember(memberId);
  if (!props.group || !member) return;
  void runMemberAction(
    `remove-${member.userId}`,
    () =>
      removeGroupMember(
        props.group?.id ?? 0,
        member.userId
      ),
    t('groups.member.feedback.removed')
  );
}

// 关闭预览弹窗并跳转到群帖子页面的评论抽屉视图
function openPostComments(postId: number): void {
  if (!props.group) return;
  closeDialog();
  void navigateTo(
    localePath(
      `/groups/posts?group=${props.group.id}&post=${postId}&comments=1`
    )
  );
}

// 关闭预览弹窗并跳转到群帖子页面的举报弹窗视图
function openPostReport(postId: number): void {
  if (!props.group) return;
  closeDialog();
  void navigateTo(
    localePath(
      `/groups/posts?group=${props.group.id}&post=${postId}&report=1`
    )
  );
}

const handleTabChange = (value: string | number) => {
  activeTab.value = String(value);
};
</script>

<template>
  <Dialog :open="open" @update:open="closeDialog">
    <DialogContent
      class="flex max-h-[calc(100dvh-1rem)] max-w-2xl flex-col overflow-hidden rounded-xl border-border/60 p-0"
    >
      <template v-if="group">
        <!-- 顶部封面图与群组身份概览区 -->
        <div
          class="relative h-32 bg-gradient-to-br from-primary/20 via-primary/10 to-background"
        >
          <img
            v-if="group.coverImage"
            :src="group.coverImage"
            :alt="group.name"
            class="h-full w-full object-cover"
          />
        </div>

        <div class="relative -mt-10 px-5 pb-4 sm:px-6">
          <div
            class="flex flex-col items-start gap-4 sm:flex-row sm:items-end"
          >
            <Avatar
              class="h-20 w-20 ring-4 ring-background shadow-md"
            >
              <AvatarImage
                :src="group.avatar"
                :alt="group.name"
              />
              <AvatarFallback
                class="bg-primary/10 text-2xl font-semibold text-primary"
              >
                {{ group.name.charAt(0) }}
              </AvatarFallback>
            </Avatar>
            <div class="min-w-0 flex-1 pb-1">
              <DialogTitle
                class="truncate text-xl font-semibold tracking-tight"
              >
                {{ group.name }}
              </DialogTitle>
              <div
                class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
              >
                <span
                  class="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 font-medium"
                >
                  <component
                    :is="getPrivacyIcon(group.privacy)"
                    class="h-3 w-3"
                  />
                  {{ getPrivacyText(group.privacy) }}
                </span>
                <span class="tabular-nums">
                  {{
                    t('groups.stats.membersCount', {
                      count: group.memberCount
                    })
                  }}
                </span>
              </div>
            </div>
          </div>

          <!-- 快捷操作栏：详情页跳转、加入/退出、邀请、通知开关与群管理设置 -->
          <div
            class="mobile-action-row mt-4 sm:flex-nowrap"
          >
            <Button
              v-if="group.slug"
              variant="secondary"
              as-child
              class="h-9 w-full rounded-full sm:w-auto"
            >
              <NuxtLink
                :to="localePath(`/groups/${encodeURIComponent(group.slug)}`)"
                @click="closeDialog"
              >
                <ArrowUpRight class="h-3.5 w-3.5" />
                {{ t('groups.detailPage.openDetailPage') }}
              </NuxtLink>
            </Button>
            <Button
              v-if="membershipAction"
              :variant="
                membershipAction.event === 'leave' ? 'outline' : 'default'
              "
              class="h-9 w-full rounded-md shadow-xs sm:w-auto"
              @click="handleJoinLeave"
            >
              {{ t(`groups.actions.${membershipAction.label}`) }}
            </Button>
            <Button
              v-if="activeMember"
              variant="outline"
              class="h-9 w-full rounded-md shadow-xs sm:w-auto"
              @click="handleInvite"
            >
              <UserPlus class="h-3.5 w-3.5" />
              {{ t('groups.actions.invite') }}
            </Button>
            <button
              v-if="activeMember"
              type="button"
              class="flex h-9 w-9 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
              :disabled="notificationLoading || notificationSaving"
              :aria-label="
                notificationsEnabled
                  ? t('groups.notifications.disabled')
                  : t('groups.notifications.enabled')
              "
              @click="toggleNotifications"
            >
              <component
                :is="notificationsEnabled ? Bell : BellOff"
                class="h-3.5 w-3.5"
              />
            </button>
            <button
              v-if="group.isOwner || group.isAdmin"
              type="button"
              class="flex h-9 w-9 items-center justify-center rounded-md border border-border/60 bg-background text-muted-foreground transition hover:bg-muted hover:text-foreground"
              :aria-label="t('groups.actions.settings')"
              @click="handleSettings"
            >
              <Settings class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div class="border-t border-border/60" />

        <!-- 详情多页签：关于 / 帖子预览（只读） / 成员列表与快捷管理 -->
        <Tabs
          :model-value="activeTab"
          class="flex flex-1 flex-col"
          @update:model-value="handleTabChange"
        >
          <div class="mx-5 mt-3 overflow-x-auto sm:mx-6">
            <TabsList
              class="grid w-max min-w-full grid-cols-3 shadow-xs"
            >
              <TabsTrigger
                value="about"
                class="text-xs font-medium"
              >
                {{ t('groups.detail.tabs.about') }}
              </TabsTrigger>
              <TabsTrigger
                value="posts"
                class="text-xs font-medium"
              >
                {{
                  t('groups.detail.tabs.posts', {
                    count: posts?.length || 0
                  })
                }}
              </TabsTrigger>
              <TabsTrigger
                value="members"
                class="text-xs font-medium"
              >
                {{
                  t('groups.detail.tabs.members', {
                    count: members?.length || 0
                  })
                }}
              </TabsTrigger>
            </TabsList>
          </div>

          <ScrollArea class="flex-1 px-5 py-4 sm:px-6">
            <TabsContent
              value="about"
              class="mt-0 grid gap-4"
            >
              <div class="grid gap-2">
                <h3
                  class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                >
                  {{ t('groups.detail.aboutTitle') }}
                </h3>
                <p
                  class="break-words text-sm leading-6 text-foreground"
                >
                  {{ group.description }}
                </p>
              </div>

              <div class="border-t border-border/60" />

              <div class="grid gap-3">
                <div
                  class="flex items-center gap-3 text-sm"
                >
                  <span
                    class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted/60 text-muted-foreground"
                  >
                    <Calendar class="h-3.5 w-3.5" />
                  </span>
                  <span class="text-muted-foreground">
                    {{
                      t('groups.detail.createdAt', {
                        date: formatDate(group.createdAt)
                      })
                    }}
                  </span>
                </div>
                <div
                  class="flex items-center gap-3 text-sm"
                >
                  <span
                    class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
                  >
                    <Users class="h-3.5 w-3.5" />
                  </span>
                  <span class="tabular-nums text-muted-foreground">
                    {{
                      t('groups.stats.membersCount', {
                        count: group.memberCount
                      })
                    }}
                  </span>
                </div>
                <div
                  class="flex items-center gap-3 text-sm"
                >
                  <span
                    class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  >
                    <MessageSquare class="h-3.5 w-3.5" />
                  </span>
                  <span class="tabular-nums text-muted-foreground">
                    {{
                      t('groups.stats.posts', {
                        count: group.postCount
                      })
                    }}
                  </span>
                </div>
              </div>

              <div class="border-t border-border/60" />

              <div class="grid gap-3">
                <h3
                  class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                >
                  {{ t('groups.detail.owner') }}
                </h3>
                <button
                  type="button"
                  class="flex w-full items-center gap-3 rounded-lg border border-border/60 bg-card p-3 text-left transition-all hover:border-border hover:shadow-sm"
                  @click="openMemberProfile(group.owner.id)"
                >
                  <Avatar class="h-10 w-10 ring-1 ring-border">
                    <AvatarImage :src="group.owner.avatar" />
                    <AvatarFallback
                      class="bg-primary/10 text-sm font-semibold text-primary"
                    >
                      {{ group.owner.nickname.charAt(0) }}
                    </AvatarFallback>
                  </Avatar>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-2">
                      <span class="truncate text-sm font-semibold tracking-tight">
                        {{ group.owner.nickname }}
                      </span>
                      <span
                        class="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-200/60 bg-amber-100/60 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300"
                      >
                        <Crown class="h-2.5 w-2.5" />
                        {{ t('groups.detail.owner') }}
                      </span>
                    </div>
                    <span class="truncate text-[11px] text-muted-foreground">
                      @{{ group.owner.username }}
                    </span>
                  </div>
                </button>
              </div>

              <div
                v-if="
                  group.category ||
                  (group.tags && group.tags.length > 0)
                "
              >
                <div class="border-t border-border/60" />
                <div class="grid gap-3 pt-4">
                  <h3
                    class="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                  >
                    {{ t('groups.detail.categoryAndTags') }}
                  </h3>
                  <div class="flex flex-wrap gap-1.5">
                    <span
                      v-if="group.category"
                      class="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary"
                    >
                      {{ getCategoryText(group.category) }}
                    </span>
                    <span
                      v-for="tag in group.tags"
                      :key="tag"
                      class="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                    >
                      #{{ tag }}
                    </span>
                  </div>
                </div>
              </div>
            </TabsContent>

            <TabsContent
              value="posts"
              class="mt-0 grid gap-3"
            >
              <div
                v-if="!posts || posts.length === 0"
                class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/60 bg-muted/10 py-12 text-sm text-muted-foreground"
              >
                <span
                  class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
                >
                  <MessageSquare class="h-5 w-5" />
                </span>
                {{ t('groups.detail.emptyPosts') }}
              </div>
              <GroupPostCard
                v-for="post in posts"
                :key="post.id"
                :post="post"
                :can-manage="group.isOwner || group.isAdmin"
                :can-vote="canPublishGroupPost(group)"
                read-only
                @comment="openPostComments"
                @report="openPostReport"
              />
            </TabsContent>

            <TabsContent value="members" class="mt-0">
              <div
                v-if="!members || members.length === 0"
                class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/60 bg-muted/10 py-12 text-sm text-muted-foreground"
              >
                <span
                  class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
                >
                  <Users class="h-5 w-5" />
                </span>
                {{ t('groups.detail.emptyMembers') }}
              </div>
              <div v-else class="grid gap-1">
                <GroupMemberCard
                  v-for="member in members"
                  :key="member.id"
                  :member="member"
                  :can-manage="
                    group.isOwner || group.isAdmin
                  "
                  :disabled="!!memberActionKey"
                  @promote="promoteMember"
                  @demote="demoteMember"
                  @mute="muteMember"
                  @unmute="unmuteMember"
                  @remove="removeMember"
                  @view-profile="openMemberProfile"
                />
              </div>
            </TabsContent>
          </ScrollArea>
        </Tabs>
      </template>
      <div v-else class="grid gap-3 p-6">
        <DialogTitle>{{ t('groups.title') }}</DialogTitle>
        <p v-if="loading" role="status">{{ t('common.loading') }}</p>
        <div v-else-if="error" class="grid justify-items-start gap-2">
          <p role="alert">{{ error }}</p>
          <Button variant="outline" @click="emit('retry')">{{ t('common.retry') }}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
