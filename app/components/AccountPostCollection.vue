<!--
  账户帖子合集组件：复用于“我的点赞（likes）”与“我的书签（bookmarks）”两个个人集合页面。
  依托 usePostFeed 管理分页拉取，在书签模式下支持 B21 收藏夹筛选；
  通过 authQueueFor 的 revision 与 identityChanging 守卫，确保账号切换或卸载后丢弃所有在途互动结果。
-->
<script setup lang="ts">
import { beginRepost } from '@/utils/optimistic-repost';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  Bookmark,
  Heart,
  Loader2,
  RefreshCw
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import TweetList from '@/components/TweetList.vue';
import RetweetModal from '@/components/RetweetModal.vue';
import BookmarkCollectionsBar from '@/components/b21/BookmarkCollectionsBar.vue';
import { usePostFeed } from '@/composables/usePostFeed';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import {
  isB21BookmarksRevisionsEnabled,
  v2ListMyBookmarkedPostsByCollection,
  type B21BookmarkFilter
} from '@/api/v2/b21-bookmarks-revisions';
import type { PostVM } from '@/types/posts';
import type { V2PostSort } from '@/types/v2';
import {
  mapPost,
  v2BookmarkPost,
  v2CreateRetweet,
  UnconfirmedRetweetError,
  v2DeletePost,
  v2LikePost,
  v2ListMyBookmarkedPosts,
  v2ListMyLikedPosts,
  v2UnlikePost,
  v2UnbookmarkPost
} from '@/services/posts';

/** kind 决定当前合集数据源与文案前缀：'likes' 表示点赞列表，'bookmarks' 表示书签列表 */
const props = defineProps<{ kind: 'likes' | 'bookmarks' }>();
const { t } = useAppLocale();
const localePath = useLocalePath();
const app = useNuxtApp();
const auth = authQueueFor(app);
const account = usePreferenceStore();
const identityChanging = ref(auth.isIdentityChanging);
/** 仅当已登录且当前未处于身份切换过渡期时，才允许触发列表加载与帖子互动 */
const active = computed(() => account.isLoggedIn && !identityChanging.value);
const label = computed(() => `account.${props.kind}`);
const icon = computed(() => props.kind === 'likes' ? Heart : Bookmark);

// B21 书签收藏夹特性开关及筛选状态（仅 bookmarks 模式生效）
const runtimeConfig = useRuntimeConfig();
const b21Enabled = computed(() =>
  isB21BookmarksRevisionsEnabled(runtimeConfig.public.b21BookmarksRevisionsEnabled)
);
const selectedCollectionFilter = ref<B21BookmarkFilter>('all');
const collectionsBarRef = ref<InstanceType<typeof BookmarkCollectionsBar> | null>(null);

// 列表排序、转发弹窗与挂载生命周期状态
const sort = ref<V2PostSort>('newest');
const isRetweetModalOpen = ref(false);
const selectedTweetForRetweet = ref<PostVM | null>(null);
const isSubmittingRetweet = ref(false);
const hasMounted = ref(false);
let unsubscribe: (() => void) | undefined;
/** 校验异步回调返回时组件仍存活、会话有效且认证代际未发生变化 */
const current = (revision: number) => hasMounted.value && active.value && revision === auth.revision;

/**
 * 帖子分页 Feed 实例：
 * - likes 模式按排序拉取个人点赞列表
 * - bookmarks 模式在开启 B21 且选中具体收藏夹时走分收藏夹接口并转换为 PostVM，否则走默认书签接口
 * 使用 app.runWithContext 确保异步分页请求内可访问 Nuxt 上下文。
 */
const feed = usePostFeed({
  debugName: `account-${props.kind}`,
  pageSize: 12,
  loadPage: (page, pageSize) => app.runWithContext(async () => {
    if (props.kind === 'likes') {
      return v2ListMyLikedPosts({ page, pageSize, sort: sort.value });
    }
    if (b21Enabled.value && selectedCollectionFilter.value !== 'all') {
      const result = await v2ListMyBookmarkedPostsByCollection({
        page,
        pageSize,
        filter: selectedCollectionFilter.value
      });
      const items = result.items.map(mapPost);
      return {
        items,
        total: result.meta?.total ?? items.length,
        page: result.meta?.page ?? page,
        pageSize: result.meta?.page_size ?? items.length,
        hasNext: result.meta?.has_next ?? false
      };
    }
    return v2ListMyBookmarkedPosts({ page, pageSize });
  })
});

const summaryText = computed(() =>
  t(`${label.value}.summary`, { count: feed.total })
);

/** 回到第 1 页并在会话激活状态下重新拉取数据 */
function refreshFirstPage(): void {
  feed.page = 1;
  if (active.value) void feed.refresh();
}

/** 翻页跳转：校验激活状态、并发加载态与页码边界 */
function changePage(page: number): void {
  if (!active.value || feed.loading || page < 1 || page > feed.totalPages) return;
  feed.page = page;
  void feed.refresh();
}

onMounted(() => {
  hasMounted.value = true;
  // 监听身份切换队列：一旦账号变更，立即作废旧 Feed、关闭转发弹窗并重置收藏夹筛选后重新加载
  unsubscribe = auth.subscribe(() => {
    identityChanging.value = auth.isIdentityChanging;
    feed.invalidate();
    selectedTweetForRetweet.value = null;
    isRetweetModalOpen.value = isSubmittingRetweet.value = false;
    selectedCollectionFilter.value = 'all';
    refreshFirstPage();
  });
  refreshFirstPage();
});

watch(sort, refreshFirstPage);
watch(selectedCollectionFilter, refreshFirstPage);
// 登录态变化时同步清理或重新拉取（身份切换过渡期交由 auth.subscribe 统一处理）
watch(() => account.isLoggedIn, loggedIn => {
  if (!loggedIn) feed.invalidate();
  if (hasMounted.value && !auth.isIdentityChanging) refreshFirstPage();
});
onBeforeUnmount(() => {
  hasMounted.value = false;
  unsubscribe?.();
  feed.invalidate();
});

/** 删除帖子成功后重刷第 1 页；通过 revision 防止跨会话误提示 */
async function handleDeleteTweet(tweetId: number): Promise<void> {
  const revision = auth.revision;
  if (!current(revision)) return;
  try {
    await v2DeletePost(tweetId);
    if (!current(revision)) return;
    refreshFirstPage();
    toast.success(t('post.feedback.deleted'));
  } catch (error) {
    if (!current(revision)) return;
    toast.error(t('post.feedback.deleteFailed'), {
      description: error instanceof Error ? error.message : undefined
    });
  }
}

function handleReplyTweet(tweet: PostVM): void {
  void navigateTo(localePath(`/tweet/${tweet.id}?reply=1`));
}

function handleRetweetTweet(tweet: PostVM): void {
  selectedTweetForRetweet.value = tweet;
  isRetweetModalOpen.value = true;
}

/** 提交转发：先通过 beginRepost 执行乐观计数更新，失败或未确认时回滚并按错误类型提示 */
async function handleSubmitRetweet({
  content,
  originalTweetId
}: {
  content: string;
  originalTweetId: number;
}): Promise<void> {
  const revision = auth.revision;
  if (!current(revision) || isSubmittingRetweet.value) return;
  isSubmittingRetweet.value = true;
  const rollback = beginRepost(originalTweetId, (id, change) => feed.patchPost(id, change));
  try {
    await v2CreateRetweet(originalTweetId, {
      content,
      visibility: 'public'
    });
    if (!current(revision)) return;
    toast.success(t('post.feedback.retweeted'));
    await feed.refresh();
  } catch (error) {
    if (!current(revision)) return;
    rollback();
    toast.error(
      error instanceof UnconfirmedRetweetError
        ? t('post.feedback.retweetUnconfirmed')
        : error instanceof Error
        ? error.message
        : t('post.feedback.retweetFailed')
    );
  } finally {
    if (current(revision)) {
      isSubmittingRetweet.value = false;
      isRetweetModalOpen.value = false;
    }
  }
}

/** 处理点赞/取消点赞；若当前处于“我的点赞”集合且取消点赞，则刷新列表移除该条目 */
async function handleLikeTweet(
  tweet: PostVM,
  action: 'like' | 'unlike'
): Promise<void> {
  const revision = auth.revision;
  if (!current(revision)) return;
  try {
    const result =
      action === 'like'
        ? await v2LikePost(tweet.id)
        : await v2UnlikePost(tweet.id);
    if (!current(revision)) return;
    if (props.kind === 'likes' && !result.isLiked) {
      refreshFirstPage();
      return;
    }
    feed.patchPost(tweet.id, current => ({
      ...current,
      viewer: {
        ...current.viewer,
        hasLiked: result.isLiked
      },
      counts: {
        ...current.counts,
        likes: result.likesCount
      }
    }));
  } catch {
    if (current(revision)) toast.error(t('post.feedback.likeFailed'));
  }
}

/**
 * 处理书签收藏/取消收藏，并通过 settle 回调通知子卡片按钮解除挂起态。
 * 在“我的书签”模式下取消收藏时，同步刷新帖子列表与 B21 收藏夹统计栏。
 */
async function handleBookmarkTweet(
  tweet: PostVM,
  action: 'mark' | 'unmark', settle?: (saved?: boolean) => void
): Promise<void> {
  const revision = auth.revision;
  if (!current(revision)) return settle?.();
  try {
    const result =
      action === 'mark'
        ? await v2BookmarkPost(tweet.id)
        : await v2UnbookmarkPost(tweet.id);
    if (!current(revision)) return settle?.();
    if (props.kind === 'bookmarks' && !result.isBookmarked) {
      settle?.(result.isBookmarked);
      refreshFirstPage();
      void collectionsBarRef.value?.refresh();
      return;
    }
    feed.patchPost(tweet.id, current => ({
      ...current,
      viewer: {
        ...current.viewer,
        hasBookmarked: result.isBookmarked
      }
    }));
    settle?.(result.isBookmarked);
  } catch {
    settle?.();
    if (current(revision)) toast.error(t('post.feedback.bookmarkFailed'));
  }
}
</script>

<template>
  <div class="grid gap-4">
    <!-- 顶部标题、排序/刷新控件、总数摘要及书签收藏夹筛选栏 -->
    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header
        class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
      >
        <div class="flex items-start gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400"
          >
            <component :is="icon" class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h2 class="text-lg font-semibold tracking-tight">
              {{ t(`${label}.title`) }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t(`${label}.description`) }}
            </p>
          </div>
        </div>
        <div class="flex flex-col gap-2 sm:flex-row">
          <Select v-if="kind === 'likes'" v-model="sort">
            <SelectTrigger class="h-9 w-full rounded-md shadow-xs sm:w-[150px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="newest">
                {{ t('account.posts.sort.newest') }}
              </SelectItem>
              <SelectItem value="oldest">
                {{ t('account.posts.sort.oldest') }}
              </SelectItem>
              <SelectItem value="popular">
                {{ t('account.posts.sort.popular') }}
              </SelectItem>
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            :disabled="feed.loading || !active"
            @click="feed.refresh"
          >
            <Loader2 v-if="feed.loading" class="h-3.5 w-3.5 animate-spin" />
            <RefreshCw v-else class="h-3.5 w-3.5" />
            {{ t('common.refresh') }}
          </Button>
        </div>
      </header>

      <div
        class="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 p-3"
      >
        <p class="text-[11px] uppercase tracking-wider text-muted-foreground">
          {{ t(`${label}.title`) }}
        </p>
        <p class="text-sm font-semibold tabular-nums">
          {{ summaryText }}
        </p>
      </div>

      <BookmarkCollectionsBar
        v-if="kind === 'bookmarks' && b21Enabled && active"
        ref="collectionsBarRef"
        v-model="selectedCollectionFilter"
      />
    </section>

    <!-- 列表主体：依次呈现加载骨架、错误态、帖子列表与空状态 -->
    <div
      v-if="feed.loading"
      class="grid gap-3"
    >
      <TweetCardSkeleton v-for="item in 3" :key="item" />
    </div>

    <div
      v-else-if="feed.error"
      class="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/60 bg-muted/10 py-12 text-center"
    >
      <span
        class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10 ring-1 ring-rose-200/60 dark:ring-rose-900/40"
      >
        <AlertTriangle class="h-5 w-5 text-rose-600 dark:text-rose-400" />
      </span>
      <p class="text-sm text-muted-foreground">{{ feed.error }}</p>
    </div>

    <TweetList
      v-else-if="feed.posts.length > 0"
      :tweets="feed.posts"
      @delete-tweet="handleDeleteTweet"
      @reply-tweet="handleReplyTweet"
      @retweet-tweet="handleRetweetTweet"
      @like-tweet="handleLikeTweet"
      @bookmark-tweet="handleBookmarkTweet"
    />

    <div
      v-else
      class="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/60 bg-muted/10 py-12 text-center"
    >
      <span
        class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
      >
        <component :is="icon" class="h-5 w-5 text-muted-foreground" />
      </span>
      <p class="text-sm font-medium">
        {{ t(`${label}.emptyTitle`) }}
      </p>
      <p class="max-w-sm text-xs text-muted-foreground">
        {{ t(`${label}.emptyDescription`) }}
      </p>
    </div>
    <!-- 多页分页控制条 -->
    <div v-if="feed.totalPages > 1" class="flex items-center justify-between gap-3">
      <Button variant="outline" :disabled="feed.loading || feed.page <= 1" @click="changePage(feed.page - 1)">
        {{ t('common.prev') }}
      </Button>
      <span class="text-sm tabular-nums" aria-live="polite">{{ feed.page }} / {{ feed.totalPages }}</span>
      <Button variant="outline" :disabled="feed.loading || feed.page >= feed.totalPages" @click="changePage(feed.page + 1)">
        {{ t('common.next') }}
      </Button>
    </div>
  </div>

  <!-- 转发编辑弹窗（按选中帖子懒挂载） -->
  <RetweetModal
    v-if="selectedTweetForRetweet"
    v-model:open="isRetweetModalOpen"
    :tweet="selectedTweetForRetweet"
    :is-submitting="isSubmittingRetweet"
    @submit-retweet="handleSubmitRetweet"
  />
</template>
