<!--
  用户个人主页（/user/[id]/profile）：
  - 展示目标用户的资料头卡片（在线状态、粉丝/关注统计、关注与屏蔽/拉黑控制）、置顶帖管理与胶囊分栏（帖子 / 回复 / 媒体）。
  - 通过 authQueueFor 与多组单调递增请求计数器（profile/tweets/pin/relationship）隔离账号切换、路由跳转与并发写操作竞态。
  - 拉取资料成功后并发加载用户帖子分页与置顶帖，并在第 1 页置顶提升、非第 1 页去重展示。
-->
<script setup lang="ts">
import { onMounted, onUnmounted, ref, computed, watch } from 'vue';
import { useNuxtApp } from '#app';
import { usePreferenceStore } from '@/stores/user';
import { authQueueFor } from '@/services/auth-request-queue';
import { setUserVisibility } from '@/api/v2/user-visibility';
import { v2ClearProfilePin, v2GetProfilePin, v2SetProfilePin } from '@/api/v2/profile-pinned-post';
import { mapPost } from '@/services/posts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import TweetList from '@/components/TweetList.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious
} from '@/components/ui/pagination';
import { toast } from 'vue-sonner';
import { useRoute, useRouter } from 'vue-router';
import { ArrowLeft, Inbox, AlertTriangle } from 'lucide-vue-next';
import type { PostVM } from '@/types/posts';
import {
  v2BookmarkPost,
  v2DeletePost,
  v2FollowUser,
  v2GetUserById,
  v2LikePost,
  v2ListUserPosts,
  v2UnlikePost,
  v2UnbookmarkPost,
  v2UnfollowUser
} from '@/services';

const route = useRoute();
const router = useRouter();
const { t } = useAppLocale();
const localePath = useLocalePath();
const app = useNuxtApp();
const queue = authQueueFor(app);
const preferenceStore = usePreferenceStore();

/** AccountHeaderCard 组件所需的用户主页头信息视图模型 */
interface AccountHeaderUser {
  id: number;
  name: string;
  title: string;
  location: string;
  email: string;
  avatar: string;
  follow: string;
  bio?: string;
  website?: string;
  verified?: boolean;
  postsCount?: number;
  stats: {
    followersCount: number;
    followingCount: number;
    likesCount: number;
  };
  point: number;
  onlineStatus: 'online' | 'offline' | 'hidden';
  lastSeenAt: string | null;
}

const user = ref<AccountHeaderUser>({
  id: 0,
  name: '',
  title: '',
  location: '',
  email: '',
  avatar: '',
  follow: 'unfollow',
  bio: '',
  website: '',
  verified: false,
  postsCount: 0,
  stats: {
    followersCount: 0,
    followingCount: 0,
    likesCount: 0
  },
  point: 0,
  onlineStatus: 'hidden',
  lastSeenAt: null
});

const baseAccountTabs: Array<{ name: string; to: string }> = [];
const localizedAccountTabs = computed(() => {
  return baseAccountTabs.map(tab => ({
    name: t(tab.name),
    to: localePath(tab.to)
  }));
});
const activeTab = ref('Overview');
// 主页内容分栏顺序及胶囊滑动高亮条的位置/宽度计算
const profilePostTab = ref<'posts' | 'replies' | 'media'>('posts');
const profileTabOrder: Array<'posts' | 'replies' | 'media'> = ['posts', 'replies', 'media'];
const profileTabPillStyle = computed(() => {
  const index = Math.max(0, profileTabOrder.indexOf(profilePostTab.value));
  const widthPct = 100 / profileTabOrder.length;
  return {
    left: `calc(${index * widthPct}% + 3px)`,
    width: `calc(${widthPct}% - 6px)`
  };
});

// 严格解析路由中的目标用户 ID：仅接受 1~16 位非零开头安全正整数，非法时回退 0
const userId = computed(() => {
  const raw = route.params.id;
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,15}$/.test(raw) || raw.trim() !== raw) return 0;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : 0;
});
const relationshipBusy = ref(false);
const blockedByViewer = ref(false);
const blockedByTarget = ref(false);
const changingIdentity = ref(queue.isIdentityChanging);
const profileLoading = ref(true);
const profileError = ref(false);
// 仅当身份稳定且已加载的资料 ID 与当前路由匹配时认为主页就绪
const profileReady = computed(() => !changingIdentity.value && user.value.id > 0 && user.value.id === userId.value);
// 仅允许已登录用户对“非本人”主页执行拉黑/屏蔽等可见性控制
const visibilityEnabled = computed(() => !changingIdentity.value && user.value.id === userId.value &&
  userId.value > 0 && preferenceStore.preferences.user.id > 0 && preferenceStore.preferences.user.id !== userId.value);
const blockDialogOpen = ref(false);
// 拉黑二次确认弹窗挂起的意图快照，绑定发起时的目标用户与认证版本，防止切号/切人后误拉黑
let blockIntent: { id: number; name: string; revision: number } | null = null;
const blockName = ref('');
let disposed = false;
// 四类异步操作独立版本号，防止乱序响应覆盖最新状态
let profileLoad = 0;
let tweetsLoad = 0;
let pinLoad = 0;
let relationshipIntent = 0;
let observedRevision = queue.revision;
// 校验异步回调返回时组件未销毁、身份未切换、目标用户与认证版本仍与发起时一致
const isCurrent = (id: number, revision: number) => !disposed && !queue.isIdentityChanging &&
  userId.value === id && queue.revision === revision;

/** 切换目标用户或认证会话版本变更时，全量重置关系态、资料、置顶帖与分页列表 */
function resetRelationship(): void {
  relationshipIntent++;
  user.value.point = 0;
  relationshipBusy.value = false;
  user.value.id = 0;
  user.value.bio = '';
  user.value.website = '';
  user.value.verified = false;
  user.value.postsCount = 0;
  blockedByViewer.value = false;
  blockedByTarget.value = false;
  blockDialogOpen.value = false;
  blockIntent = null;
  profileLoading.value = true;
  profileError.value = false;
  tweetsLoad++;
  pinLoad++;
  pinnedTweet.value = null;
  profilePinPending.value = false;
  tweetsLoading.value = false;
  tweetsError.value = null;
  fullTweets.value = [];
  totalTweetsCount.value = 0;
  profilePostTab.value = 'posts';
  page.value = 1;
}

// 订阅认证队列：版本改变时立即清空旧会话数据；切换稳定后自动按新身份重新拉取主页
const unsubscribe = queue.subscribe(() => {
  const settled = changingIdentity.value && !queue.isIdentityChanging;
  const changed = observedRevision !== queue.revision;
  changingIdentity.value = queue.isIdentityChanging;
  if (changed) {
    observedRevision = queue.revision;
    resetRelationship();
  }
  if ((changed || settled) && !queue.isIdentityChanging) {
    void refreshProfilePage();
  }
});
// 弹窗关闭即销毁挂起的拉黑意图，避免残留状态
watch(blockDialogOpen, (open) => {
  if (!open) blockIntent = null;
}, { flush: 'sync' });
// 动态路由切换至其他用户主页时同步清空现场并重拉资料
watch(userId, () => {
  resetRelationship();
  void refreshProfilePage();
}, { flush: 'sync' });
onUnmounted(() => { disposed = true; unsubscribe(); });

const page = ref(1);
const pageSize = ref(10);
const fullTweets = ref<PostVM[]>([]);
const pinnedTweet = ref<PostVM | null>(null);
const profilePinPending = ref(false);
// 仅本人登录访问自己主页时允许设置或取消主页置顶帖
const canManageProfilePin = computed(() => profileReady.value && preferenceStore.isLoggedIn &&
  preferenceStore.preferences.user.id === userId.value);
// 合成最终展示的帖子列表：双方未拉黑时在第 1 页将置顶帖提至首位、其余页去重剔除，再按当前分栏过滤
const visibleProfileTweets = computed(() => {
  const pin = pinnedTweet.value;
  const base = !pin || blockedByViewer.value || blockedByTarget.value
    ? fullTweets.value
    : (() => {
        const other = fullTweets.value.filter(tweet => tweet.id !== pin.id);
        return page.value === 1 ? [fullTweets.value.find(tweet => tweet.id === pin.id) ?? pin, ...other] : other;
      })();
  if (profilePostTab.value === 'replies') {
    return base.filter(tweet => tweet.replyToPostId !== null);
  }
  if (profilePostTab.value === 'media') {
    return base.filter(tweet => tweet.media.length > 0);
  }
  return base;
});
const tweetsLoading = ref(false);
const tweetsError = ref<string | null>(null);
const totalTweetsCount = ref(0);

const totalPages = computed(() =>
  Math.max(1, Math.ceil(totalTweetsCount.value / pageSize.value))
);

/** 拉取目标用户公开资料与双方关注/拉黑关系，返回布尔值供上层决定是否继续加载帖子与置顶 */
async function loadUserProfile(): Promise<boolean> {
  const id = userId.value;
  const revision = queue.revision;
  if (!isCurrent(id, revision)) return false;
  const load = ++profileLoad;
  profileLoading.value = true;
  profileError.value = false;
  try {
    if (!id) throw new Error('Invalid profile route');
    const publicUser = await app.runWithContext(() => v2GetUserById(id));
    if (!isCurrent(id, revision) || load !== profileLoad) return false;
    user.value.id = publicUser.id;
    user.value.name = publicUser.name;
    user.value.title = publicUser.username;
    user.value.location = publicUser.location;
    user.value.avatar = publicUser.avatarUrl;
    user.value.bio = publicUser.bio;
    user.value.website = publicUser.website;
    user.value.verified = publicUser.verified;
    user.value.postsCount = publicUser.postsCount;
    user.value.onlineStatus = publicUser.onlineStatus;
    user.value.lastSeenAt = publicUser.lastSeenAt;
    user.value.stats.followersCount =
      publicUser.followersCount;
    user.value.stats.followingCount =
      publicUser.followingCount;
    user.value.follow = publicUser.relationship.isFollowing
      ? 'follow'
      : 'unfollow';
    blockedByViewer.value = publicUser.relationship.isBlocking;
    blockedByTarget.value = publicUser.relationship.isBlocked;
    return true;
  } catch {
    if (isCurrent(id, revision) && load === profileLoad) {
      user.value.id = 0;
      profileError.value = true;
    }
    return false;
  } finally {
    if (isCurrent(id, revision) && load === profileLoad) profileLoading.value = false;
  }
}

/** 按当前页码拉取用户发布的帖子列表，使用 tweetsLoad 与页码校验屏蔽乱序响应 */
async function loadTweets() {
  const id = userId.value;
  const revision = queue.revision;
  const requestedPage = page.value;
  if (!profileReady.value || !isCurrent(id, revision)) return;
  const load = ++tweetsLoad;
  const current = () => load === tweetsLoad && profileReady.value &&
    isCurrent(id, revision) && page.value === requestedPage;
  tweetsLoading.value = true;
  tweetsError.value = null;
  try {
    const result = await app.runWithContext(() => v2ListUserPosts(id, {
      page: requestedPage,
      pageSize: pageSize.value,
      sort: 'newest'
    }));
    if (!current()) return;
    fullTweets.value = result.items;
    totalTweetsCount.value = result.total;
  } catch (error) {
    if (!current()) return;
    tweetsError.value =
      error instanceof Error
        ? error.message
        : t('post.feed.loadFailed');
    fullTweets.value = [];
    totalTweetsCount.value = 0;
  } finally {
    if (current()) tweetsLoading.value = false;
  }
}

// 页码变化时重新拉取对应页帖子
watch(page, () => {
  void loadTweets();
});

/** 查询目标用户的主页置顶帖；拉取失败时静默降级为无置顶，不影响主帖流展示 */
async function loadPinnedTweet() {
  const id = userId.value, revision = queue.revision, load = ++pinLoad;
  if (!profileReady.value || !isCurrent(id,revision)) return;
  const current = () => load === pinLoad && profileReady.value && isCurrent(id,revision);
  try {
    const pin = await app.runWithContext(() => v2GetProfilePin(id));
    if (current()) pinnedTweet.value = pin ? mapPost(pin) : null;
  } catch {
    if (current()) pinnedTweet.value = null;
  }
}

/** 切换本人主页置顶帖：校验作者归属与提交锁，设为置顶后跳回第 1 页使置顶立即置首可见 */
async function handleToggleProfilePin(tweet: PostVM) {
  const id = userId.value, revision = queue.revision;
  if (!canManageProfilePin.value || tweet.author.id !== id || profilePinPending.value || !isCurrent(id,revision)) return;
  const clear = pinnedTweet.value?.id === tweet.id;
  // 递增 pinLoad 压制任何并发中的置顶查询覆盖本次操作结果
  pinLoad++;
  profilePinPending.value = true;
  try {
    await app.runWithContext(() => clear ? v2ClearProfilePin() : v2SetProfilePin(tweet.id));
    if (!isCurrent(id,revision)) return;
    pinnedTweet.value = clear ? null : tweet;
    if (!clear) page.value = 1;
    toast.success(t(clear ? 'post.profilePin.cleared' : 'post.profilePin.saved'));
  } catch {
    if (isCurrent(id,revision)) toast.error(t('common.operationFailed'));
  } finally {
    if (isCurrent(id,revision)) profilePinPending.value = false;
  }
}

/** 刷新个人主页全量数据：先拉取资料，成功后再并发加载帖子流与置顶帖 */
async function refreshProfilePage(): Promise<void> {
  if (!await loadUserProfile()) return;
  await Promise.all([
    loadTweets(),
    loadPinnedTweet()
  ]);
}

onMounted(() => {
  void refreshProfilePage();
});

/** 删除主页帖子，并同步清理置顶引用与扣减总帖数 */
async function handleDeleteTweet(tweetId: number) {
  try {
    await v2DeletePost(tweetId);
    toast.success(t('post.feedback.deleted'));
    fullTweets.value = fullTweets.value.filter(
      tweet => tweet.id !== tweetId
    );
    if (pinnedTweet.value?.id === tweetId) {
      pinLoad++;
      pinnedTweet.value = null;
    }
    totalTweetsCount.value = Math.max(totalTweetsCount.value - 1, 0);
  } catch {
    toast.error(t('post.feedback.deleteFailed'));
  }
}

/** 主页点击回复跳转至帖子详情页 */
function handleReplyTweet(tweet: PostVM) {
  const detailPage = localePath(`/tweet/${tweet.id}`);
  return navigateTo(detailPage);
}

/** 主页点击转发跳转至帖子详情页 */
function handleRetweetTweet(tweet: PostVM) {
  const detailPage = localePath(`/tweet/${tweet.id}`);
  return navigateTo(detailPage);
}

/** 同步修补普通列表与置顶槽位中的同 ID 帖子，保持两处互动计数一致 */
function updateProfileTweet(id: number, update: (tweet: PostVM) => PostVM) {
  fullTweets.value = fullTweets.value.map(tweet => tweet.id === id ? update(tweet) : tweet);
  if (pinnedTweet.value?.id === id) pinnedTweet.value = update(pinnedTweet.value);
}

/** 切换帖子点赞状态并原地更新列表与置顶帖状态 */
async function handleLikeTweet(
  tweet: PostVM,
  action: 'like' | 'unlike'
) {
  try {
    const result =
      action === 'like'
        ? await v2LikePost(tweet.id)
        : await v2UnlikePost(tweet.id);
    updateProfileTweet(tweet.id,currentTweet => ({
        ...currentTweet,
        viewer: {
          ...currentTweet.viewer,
          hasLiked: result.isLiked
        },
        counts: {
          ...currentTweet.counts,
          likes: result.likesCount
        }
    }));
  } catch {
    toast.error(t('common.operationFailed'));
  }
}

/** 切换帖子收藏状态，校验页面归属后同步卡片并通过 settle 回调通知子组件 */
async function handleBookmarkTweet(
  tweet: PostVM,
  action: 'mark' | 'unmark', settle?: (saved?: boolean) => void
) {
  const id = userId.value, revision = queue.revision;
  try {
    const result =
      action === 'mark'
        ? await v2BookmarkPost(tweet.id)
        : await v2UnbookmarkPost(tweet.id);
    if (!isCurrent(id, revision)) return settle?.();
    updateProfileTweet(tweet.id,currentTweet => ({
        ...currentTweet,
        viewer: {
          ...currentTweet.viewer,
          hasBookmarked: result.isBookmarked
        }
    }));
    settle?.(result.isBookmarked);
  } catch {
    settle?.();
    if (isCurrent(id, revision)) toast.error(t('common.operationFailed'));
  }
}

/** 边界校验翻页并在客户端平滑滚动回顶部 */
function goToPage(newPage: number) {
  if (newPage >= 1 && newPage <= totalPages.value) {
    page.value = newPage;
    if (import.meta.client) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }
}

/**
 * 关注或取消关注目标用户：
 * 存在任意方向拉黑关系或关系操作在途时拒绝执行；
 * 成功后递增 profileLoad 防止并发资料请求回写旧关系，并更新关注态与粉丝数。
 */
async function followUser(targetUser: AccountHeaderUser, active: string) {
  const id = targetUser.id, revision = queue.revision, name = targetUser.name;
  if (id <= 0 || !isCurrent(id, revision) || relationshipBusy.value || blockedByViewer.value || blockedByTarget.value) return;
  const intent = ++relationshipIntent;
  relationshipBusy.value = true;
  try {
    const result =
      active === 'follow'
        ? await v2FollowUser(id)
        : await v2UnfollowUser(id);
    if (!isCurrent(id, revision) || intent !== relationshipIntent) return;
    profileLoad++;
    user.value.follow =
      result.relationship === 'following'
        ? 'follow'
        : 'unfollow';
    user.value.stats.followersCount = result.followersCount;
    toast.success(
      t(
        active === 'follow'
          ? 'account.follow.success'
          : 'account.follow.unfollowSuccess',
        { name }
      )
    );
  } catch {
    if (isCurrent(id, revision) && intent === relationshipIntent) toast.error(t('account.follow.failed'));
  } finally {
    if (isCurrent(id, revision) && intent === relationshipIntent) relationshipBusy.value = false;
  }
}

/** 发起用户可见性管控（拉黑 / 永久屏蔽 / 屏蔽 24 小时）：拉黑需先经确认弹窗，屏蔽直接生效 */
function startVisibility(action: 'block' | 'mute' | 'muteDay'): void {
  if (!visibilityEnabled.value || relationshipBusy.value) return;
  const target = { id: user.value.id, revision: queue.revision, name: user.value.name };
  if (action === 'block') {
    blockIntent = target;
    blockName.value = target.name;
    blockDialogOpen.value = true;
    return;
  }
  void applyVisibility(target, action);
}

/** 确认弹窗提交拉黑，消费并清空暂存的 blockIntent */
function confirmBlock(): void {
  const target = blockIntent;
  blockIntent = null;
  blockDialogOpen.value = false;
  if (target) void applyVisibility(target, 'block');
}

/**
 * 执行拉黑或屏蔽接口：
 * - `muteDay` 计算 24 小时后的 ISO 过期时间；
 * - 拉黑成功后立即清空置顶帖、重置关注态并重拉资料以同步后端受限视图。
 */
async function applyVisibility(target: { id: number; revision: number }, action: 'block' | 'mute' | 'muteDay') {
  if (!visibilityEnabled.value || relationshipBusy.value || !isCurrent(target.id, target.revision)) return;
  const intent = ++relationshipIntent;
  relationshipBusy.value = true;
  try {
    const expiry = action === 'muteDay' ? new Date(Date.now() + 86_400_000).toISOString() : undefined;
    await setUserVisibility(action === 'block' ? 'blocks' : 'mutes', target.id, false, expiry);
    if (!isCurrent(target.id, target.revision) || intent !== relationshipIntent) return;
    profileLoad++;
    if (action === 'block') {
      pinLoad++;
      pinnedTweet.value = null;
      user.value.point = 0;
      blockedByViewer.value = true;
      user.value.follow = 'unfollow';
      await loadUserProfile();
    }
    if (isCurrent(target.id, target.revision) && intent === relationshipIntent) toast.success(t('visibility.saved'));
  } catch {
    if (isCurrent(target.id, target.revision) && intent === relationshipIntent) toast.error(t('common.operationFailed'));
  } finally {
    if (isCurrent(target.id, target.revision) && intent === relationshipIntent) relationshipBusy.value = false;
  }
}
</script>

<template>
  <div class="min-w-0">
    <!-- 吸顶个人主页顶栏：返回按钮、用户昵称与发帖总数 -->
    <header
      class="sticky top-0 z-20 flex h-14 items-center gap-3 bg-background/90 px-3 backdrop-blur-xl sm:px-0"
    >
      <button
        type="button"
        class="pressable inline-flex size-9 shrink-0 items-center justify-center rounded-full text-foreground transition-colors hover:bg-accent"
        :aria-label="t('common.back')"
        @click="router.back()"
      >
        <ArrowLeft class="size-5" />
      </button>
      <div class="min-w-0">
        <h1 class="truncate text-[18px] font-semibold tracking-tight text-foreground">
          {{ profileReady ? (user.name || `@${user.title}`) : t('nav.main.profile') }}
        </h1>
        <p v-if="profileReady" class="truncate text-xs text-[var(--ink-tertiary)]">
          {{ t('account.profileTabs.postsCount', { count: user.postsCount ?? totalTweetsCount }) }}
        </p>
      </div>
    </header>

    <!-- 个人主页三态平滑切换：骨架屏 / 加载错误重试 / 资料头与帖子流 -->
    <MotionSkeletonSwap>
    <div aria-busy="true" v-if="profileLoading && !profileReady" class="space-y-3 px-3 pt-2 sm:px-0">
      <div class="overflow-hidden rounded-[20px] bg-card">
        <div class="h-[116px] w3-shimmer bg-secondary" />
        <div class="space-y-3 px-4 pb-5">
          <div class="-mt-10 size-20 w3-shimmer rounded-full bg-secondary ring-4 ring-card" />
          <div class="h-5 w-40 w3-shimmer rounded-lg bg-secondary" />
          <div class="h-4 w-28 w3-shimmer rounded-lg bg-secondary" />
        </div>
      </div>
      <div class="space-y-3">
        <TweetCardSkeleton v-for="i in 3" :key="i" />
      </div>
    </div>

    <div v-else-if="profileError" class="px-3 pt-2 sm:px-0">
      <div class="grid justify-items-start gap-3 rounded-[20px] bg-card p-6">
        <p role="alert" class="text-sm text-destructive">{{ t('account.errors.loadUser') }}</p>
        <Button variant="secondary" size="sm" class="rounded-full" @click="refreshProfilePage">{{ t('common.retry') }}</Button>
      </div>
    </div>

    <div v-else-if="profileReady">
      <!-- 用户头部资料卡片（含关注与屏蔽/拉黑菜单入口） -->
      <div class="px-3 pt-1 sm:px-0">
        <AccountHeaderCard
          social-mode
          :user="user"
          :account-tabs="localizedAccountTabs"
          v-model="activeTab"
          :interaction-blocked="blockedByViewer || blockedByTarget"
          :relationship-busy="relationshipBusy || changingIdentity"
          :visibility-actions="visibilityEnabled"
          :blocked-by-viewer="blockedByViewer"
          :analytics-available="false"
          @follow="followUser"
          @visibility="startVisibility"
          @refresh="refreshProfilePage"
        />
      </div>

      <!-- 拉黑二次确认弹窗 -->
      <Dialog v-model:open="blockDialogOpen">
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{{ t('visibility.block') }}</DialogTitle>
            <DialogDescription>{{ t('visibility.confirmBlock', { name: blockName }) }}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" class="rounded-full" @click="blockDialogOpen = false">{{ t('common.cancel') }}</Button>
            <Button variant="destructive" class="rounded-full" @click="confirmBlock">{{ t('visibility.block') }}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <!-- Capsule Segmented Tabs (Posts / Replies / Media) -->
      <!-- 吸顶胶囊分段切换栏（帖子 / 回复 / 媒体），滑块由 profileTabPillStyle 驱动 -->
      <div
        class="sticky top-14 z-10 bg-background/75 px-3 py-2.5 backdrop-blur-xl sm:px-0"
        role="tablist"
      >
        <div class="relative flex h-10 items-center rounded-full bg-secondary p-[3px]">
          <span
            aria-hidden="true"
            class="pointer-events-none absolute top-[3px] bottom-[3px] rounded-full bg-primary shadow-[0_2px_8px_rgba(0,122,255,0.28)] transition-[left,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] dark:shadow-none"
            :style="profileTabPillStyle"
          />
          <button
            v-for="tabKey in profileTabOrder"
            :key="tabKey"
            type="button"
            role="tab"
            :aria-selected="profilePostTab === tabKey"
            class="relative z-10 flex h-full flex-1 items-center justify-center rounded-full text-[13.5px] transition-colors"
            :class="profilePostTab === tabKey ? 'font-semibold text-primary-foreground' : 'font-medium text-muted-foreground hover:text-foreground'"
            @click="profilePostTab = tabKey"
          >
            {{ t(`account.profileTabs.${tabKey}`) }}
          </button>
        </div>
      </div>

      <!-- 用户帖子流区域：骨架屏 / 加载失败 / 帖子列表（含置顶操作）/ 空状态与底部分页器 -->
      <section class="pb-10">
        <div v-if="tweetsLoading" class="space-y-3 px-3 py-2 sm:px-0">
          <TweetCardSkeleton v-for="i in 4" :key="i" />
        </div>

        <div v-else-if="tweetsError" class="px-3 py-2 sm:px-0">
          <div class="flex flex-col items-center justify-center gap-2 rounded-[20px] bg-card py-12 text-center">
            <span class="flex size-12 items-center justify-center rounded-full bg-rose-500/10">
              <AlertTriangle class="size-5 text-rose-500" />
            </span>
            <p class="text-sm text-rose-600 dark:text-rose-400">{{ tweetsError }}</p>
            <Button variant="secondary" size="sm" class="rounded-full" @click="loadTweets">{{ t('common.retry') }}</Button>
          </div>
        </div>

        <TweetList
          v-else-if="visibleProfileTweets.length > 0"
          :tweets="visibleProfileTweets"
          :pinned-post-id="pinnedTweet?.id"
          :can-manage-profile-pin="canManageProfilePin"
          :profile-pin-pending="profilePinPending"
          @delete-tweet="handleDeleteTweet"
          @reply-tweet="handleReplyTweet"
          @retweet-tweet="handleRetweetTweet"
          @like-tweet="handleLikeTweet"
          @bookmark-tweet="handleBookmarkTweet"
          @toggle-profile-pin="handleToggleProfilePin"
        />

        <div v-else class="px-3 py-2 sm:px-0">
          <div class="flex flex-col items-center justify-center gap-2 rounded-[20px] bg-card px-4 py-14 text-center">
            <span class="flex size-12 items-center justify-center rounded-full bg-secondary">
              <Inbox class="size-5 text-muted-foreground" />
            </span>
            <p class="text-sm text-muted-foreground">
              {{ t('post.feed.emptyUserPosts') }}
            </p>
          </div>
        </div>

        <div v-if="totalPages > 1" class="px-3 py-4 sm:px-0">
          <Pagination
            v-model:page="page"
            :items-per-page="pageSize"
            :total="totalTweetsCount"
            class="flex justify-center"
          >
            <PaginationContent v-slot="{ items }">
              <PaginationPrevious />
              <template v-for="(item, index) in items" :key="index">
                <PaginationItem
                  v-if="item.type === 'page'"
                  :value="item.value"
                  :is-active="item.value === page"
                >
                  {{ item.value }}
                </PaginationItem>
              </template>
              <PaginationNext />
            </PaginationContent>
          </Pagination>
        </div>
      </section>
    </div>
    </MotionSkeletonSwap>
  </div>
</template>
