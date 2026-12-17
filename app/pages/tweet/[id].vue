<!--
  帖子详情页（/tweet/[id]）：
  - 展示单条主帖正文、阅读进度条、点赞用户列表及特性开关控制的 B21（收藏夹/编辑历史）、B23（AI 阅读工具）、B31（讨论串视图）与 AI 讨论摘要入口。
  - 承载底部三标签互动区（评论 / 回复帖 / 转发帖），支持单评论引用聚焦（?comment=ID）与自动打开回复编辑器（?reply=1）。
  - 通过 authQueueFor 与多组单调递增请求版本号（tweet/comments/commentView/related）抵御切号、切路由与并发竞态。
-->
<script lang="ts" setup>
import { beginRepost } from '@/utils/optimistic-repost';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type {
  CreatePostFormVM,
  CommentVM,
  PostVM,
  PreviewPostVM
} from '@/services';
import {
  v2BookmarkPost,
  v2CreateComment,
  v2CreatePost,
  v2CreateRetweet,
  UnconfirmedPostError,
  UnconfirmedRetweetError,
  v2DeletePost,
  v2DeleteComment,
  v2GetPost,
  v2LikeComment,
  v2LikePost,
  v2ListComments,
  v2ListPostReplies,
  v2ListPostRetweets,
  v2UnlikeComment,
  v2UnlikePost,
  v2UnbookmarkPost,
} from '@/services';
import TweetCard from '@/components/TweetCard.vue';
import ReadingProgressBar from '@/components/motion/ReadingProgressBar.vue';
import PostLikersDialog from '@/components/PostLikersDialog.vue';
import BookmarkCollectionPickerDialog from '@/components/b21/BookmarkCollectionPickerDialog.vue';
import PostRevisionsDialog from '@/components/b21/PostRevisionsDialog.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import TweetList from '@/components/TweetList.vue';
import CommentSection from '@/components/CommentSection.vue';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import TweetComposer from '@/components/TweetComposer.vue';
import { isB21BookmarksRevisionsEnabled } from '@/api/v2/b21-bookmarks-revisions';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  AlertTriangle,
  ArrowLeft,
  CornerDownLeft,
  Inbox,
  Loader2,
  MessageSquare,
  Sparkles
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { useRoute } from 'vue-router';
import { usePreferenceStore } from '~/stores/user';
import { authQueueFor } from '@/services/auth-request-queue';
import { discussionDraft, stageDiscussionDraft } from '@/utils/ai-discussion-draft';
import AiPostReadingTools from '@/components/b23/AiPostReadingTools.vue';
import { isB23AiReadingEnabled } from '@/utils/b23-ai-reading';
import B31PostThreadDialog from '@/components/b31/B31PostThreadDialog.vue';
import { isB31ClientEnabled } from '@/utils/b31-client';

const route = useRoute();
const localePath = useLocalePath();
const preferenceStore = usePreferenceStore();
const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
const router = useRouter();
// 按运行时公共配置决定是否启用 B23 AI 阅读工具、B31 讨论串与 B21 收藏夹/修订历史功能
const b23AiReadingEnabled = computed(() =>
  isB23AiReadingEnabled(useRuntimeConfig().public)
);
const b31ClientEnabled = computed(() =>
  isB31ClientEnabled(useRuntimeConfig().public)
);
const b31ThreadViewOpen = ref(false);
// 捕获页面初始化时的认证队列版本；一旦身份切换或卸载即置 expired 并清空敏感视图状态
const owner = auth.revision;
const expired = ref(auth.isIdentityChanging);
const runtimeConfig = useRuntimeConfig();
const b21Enabled = computed(() =>
  isB21BookmarksRevisionsEnabled(runtimeConfig.public.b21BookmarksRevisionsEnabled)
);

const currentPostId = computed(() => Number(route.params.id));
// 解析单条引用评论 ID（来自通知或 AI 知识库引用）：严格校验为 1~16 位非零开头安全正整数
const citedCommentId = computed(() => {
  const value = route.query.comment;
  return typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) &&
    value.trim() === value && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
});
const tweet = ref<PostVM | null>(null);
const comments = ref<CommentVM[]>([]);
// 正在提交评论点赞的 ID 集合，防止同一评论在途重复点击
const pendingCommentLikeIds = ref(new Set<number>());
const commentToDelete = ref<number | null>(null);
const deletingComment = ref(false);
const relatedPosts = ref<PostVM[]>([]);
type RelatedPostKind = 'replies' | 'retweets';
type DetailSectionTab = 'comments' | 'replies' | 'retweets';
const relatedKind = ref<RelatedPostKind>('replies');
const detailTab = ref<DetailSectionTab>('comments');
const tweetPending = ref(false);
const commentPending = ref(false);
const summaryPending = ref(false);
const relatedPending = ref(false);
const tweetError = ref<string | null>(null);
const commentError = ref<string | null>(null);
const relatedError = ref<string | null>(null);
const relatedPage = ref(1);
const relatedPageSize = 10;
const relatedTotal = ref(0);
const relatedHasNext = ref(false);
// 各异步加载通道的独立递增版本号，用于丢弃乱序返回的陈旧响应
let commentsRevision = 0;
let commentViewRevision = 0;
let tweetRevision = 0;
let relatedRevision = 0;

const isRetweetModalOpen = ref(false);
const selectedTweetForRetweet = ref<PostVM | null>(null);
const isSubmittingRetweet = ref(false);
const isReplyComposerOpen = ref(false);
const selectedTweetForReply = ref<PreviewPostVM | null>(null);
const isSubmittingReplyPost = ref(false);
const replyComposerRef =
  ref<InstanceType<typeof TweetComposer> | null>(null);

/** 判断当前组件实例是否仍归属初始认证会话且未被销毁 */
function active(): boolean {
  return !expired.value && !auth.isIdentityChanging && auth.revision === owner;
}

/** 捕获当前主帖 ID 生成异步有效性校验闭包，防止跨帖跳转后旧请求回写 */
function currentPage() {
  const post = currentPostId.value;
  return () => active() && currentPostId.value === post;
}

/**
 * 发起 AI 讨论摘要并跳转到写作页：
 * 仅对已登录用户浏览完整公开帖（非单评论引用态）生效；
 * 会先重新向后端校验已见评论和最新主帖正文以防摘要包含已删/私密内容，
 * 暂存草稿后跳转 `/ai/writing`，若路由跳转未落到目标页则立即回滚清理暂存。
 */
async function openDiscussionSummary(): Promise<void> {
  const post = tweet.value;
  if (!active() || !preferenceStore.isLoggedIn || post?.id !== currentPostId.value ||
      post.visibility !== 'public' || citedCommentId.value !== undefined || summaryPending.value) return;
  const page = currentPage();
  const view = commentViewRevision;
  const source = tweetRevision;
  const valid = () => page() && view === commentViewRevision &&
    source === tweetRevision && citedCommentId.value === undefined;
  // 仅保留当前视图中已呈现且后端二次查询仍存在的评论，避免带入过期或越权内容
  const seen = new Set(comments.value.filter(comment => comment.postId === post.id).map(comment => comment.id));
  summaryPending.value = true;
  try {
    const confirmed = seen.size
      ? (await v2ListComments(post.id, { page: 1, pageSize: 20, sort: 'oldest' })).items
        .filter(comment => comment.postId === post.id && seen.delete(comment.id))
      : [];
    if (!valid()) return;
    const updated = await v2GetPost(post.id);
    if (!valid()) return;
    const text = updated.id === post.id ? discussionDraft(updated, confirmed) : '';
    if (!text) throw Error('DISCUSSION_SUMMARY_UNAVAILABLE');
    const path = localePath('/ai/writing');
    const cancel = stageDiscussionDraft(app, auth.revision, text);
    try {
      // 若导航被守卫中止、取消或重定向到其他路径，立即撤销暂存草稿
      if (await router.push(path) || router.currentRoute.value.path !== path) cancel();
    } catch (error) {
      cancel();
      throw error;
    }
  } catch {
    if (valid()) toast.error(t('aiWriting.summaryUnavailable'));
  } finally {
    summaryPending.value = false;
  }
}

/** 关闭所有交互弹窗并重置提交锁状态（用于切换帖子或会话失效时清理现场） */
function clearInteractions() {
  commentToDelete.value = null;
  closeReplyComposer();
  isRetweetModalOpen.value = false;
  selectedTweetForRetweet.value = null;
  isSubmittingRetweet.value = false;
  isSubmittingReplyPost.value = false;
}

/** 会话过期处理：标记失效并清空主帖、评论、关联帖及全部弹窗，防止跨账号内容残留 */
function expire() {
  expired.value = true;
  tweet.value = null;
  comments.value = [];
  relatedPosts.value = [];
  clearInteractions();
}

let stopAuth: (() => void) | undefined;
onMounted(() => {
  // 监听认证状态队列变化，一旦不属于原会话即刻失效页面
  stopAuth = auth.subscribe(() => {
    if (!active()) expire();
  });
  if (!active()) expire();
});
onBeforeUnmount(() => {
  stopAuth?.();
  expired.value = true;
});

/** 拉取当前主帖详情，结合 tweetRevision 与路由守卫避免旧响应覆盖 */
async function loadTweet() {
  if (!active()) return;
  const revision = ++tweetRevision;
  const valid = currentPage();
  const apply = () => valid() && revision === tweetRevision;
  tweetPending.value = true;
  tweetError.value = null;
  try {
    const result = await v2GetPost(currentPostId.value);
    if (apply()) tweet.value = result;
  } catch (error) {
    if (!apply()) return;
    tweetError.value =
      error instanceof Error
        ? error.message
        : t('post.feed.loadFailed');
  } finally {
    if (apply()) tweetPending.value = false;
  }
}

/**
 * 加载评论列表：
 * - 若 URL 指定了 citedCommentId，仅请求该评论并二次过滤确认其归属当前主帖；
 * - 否则按时间正序拉取最多 100 条常规评论。
 */
async function loadComments() {
  if (!active()) return;
  const revision = ++commentsRevision;
  const postId = currentPostId.value;
  const commentId = citedCommentId.value;
  const current = () => active() && revision === commentsRevision &&
    postId === currentPostId.value && commentId === citedCommentId.value;
  commentPending.value = true;
  commentError.value = null;
  try {
    const result = await v2ListComments(
      postId,
      commentId !== undefined ? { commentId } : {
        page: 1,
        pageSize: 100,
        sort: 'oldest'
      }
    );
    if (!current()) return;
    comments.value = commentId === undefined
      ? result.items
      : result.items.filter(item => item.id === commentId && item.postId === postId);
  } catch (error) {
    if (!current()) return;
    commentError.value =
      error instanceof Error
        ? error.message
        : t('comment.feedback.loadFailed');
  } finally {
    if (current()) commentPending.value = false;
  }
}

/**
 * 加载主帖下的关联帖流（回复帖或转发帖），仅在已登录且非单评论引用模式下生效。
 * 增量追加时按目标来源 ID（replyToPostId / repostOfPostId）与已有集合去重。
 */
async function loadRelatedPosts(reset = true): Promise<void> {
  if (!active() || !preferenceStore.isLoggedIn || citedCommentId.value !== undefined ||
      (!reset && (relatedPending.value || !relatedHasNext.value))) return;
  const revision = ++relatedRevision;
  const postId = currentPostId.value;
  const kind = relatedKind.value;
  const page = reset ? 1 : relatedPage.value + 1;
  const valid = currentPage();
  const apply = () => valid() && preferenceStore.isLoggedIn &&
    revision === relatedRevision && relatedKind.value === kind &&
    citedCommentId.value === undefined;
  if (reset) {
    relatedPosts.value = [];
    relatedTotal.value = 0;
    relatedHasNext.value = false;
  }

  relatedPending.value = true;
  relatedError.value = null;

  try {
    const list = kind === 'replies' ? v2ListPostReplies : v2ListPostRetweets;
    const result = await list(postId, {
      page,
      pageSize: relatedPageSize,
      sort: 'oldest'
    });
    if (!apply()) return;
    // 校验返回条目确属当前主帖的回复/转发且未重复，再追加到列表尾部
    const seen = new Set(relatedPosts.value.map(post => post.id));
    const items = result.items.filter(post => {
      const source = kind === 'replies' ? post.replyToPostId : post.repostOfPostId;
      if (source !== postId || seen.has(post.id)) return false;
      seen.add(post.id);
      return true;
    });
    relatedPosts.value = [...relatedPosts.value, ...items];
    relatedPage.value = page;
    relatedTotal.value = result.total;
    relatedHasNext.value = result.hasNext;
  } catch (error) {
    if (!apply()) return;
    relatedError.value =
      error instanceof Error
        ? error.message
        : t(kind === 'replies' ? 'post.replies.loadFailed' : 'post.reposts.loadFailed');
  } finally {
    if (apply()) relatedPending.value = false;
  }
}

/** 翻页加载更多关联回复或转发帖 */
async function loadMoreRelatedPosts(): Promise<void> {
  await loadRelatedPosts(false);
}

/** 切换关联帖类别（回复帖 / 转发帖）并重置拉取第一页 */
function selectRelatedKind(kind: RelatedPostKind) {
  if (relatedKind.value === kind) return;
  relatedKind.value = kind;
  void loadRelatedPosts();
}

// 登录状态变更时同步拉取或清空关联回复/转发数据
watch(() => preferenceStore.isLoggedIn, signedIn => {
  if (signedIn) {
    void loadRelatedPosts();
  } else {
    relatedRevision++;
    relatedPosts.value = [];
    relatedTotal.value = 0;
    relatedHasNext.value = false;
    relatedPending.value = false;
    relatedError.value = null;
  }
});

/** 并发拉取详情页全部数据（处于单评论引用视图时跳过关联帖请求） */
async function loadPageData(): Promise<void> {
  await Promise.all([
    loadTweet(),
    loadComments(),
    ...(citedCommentId.value === undefined ? [loadRelatedPosts(true)] : [])
  ]);
}

// 首屏加载数据，并在 URL 携带 ?reply=1 时自动弹出回复帖编辑器
await loadPageData();
openReplyFromRoute();

// 监听帖子 ID 与引用评论 ID：切换帖子时彻底重置状态并全量加载；仅切换评论聚焦时保留主帖只刷新评论及按需刷新关联帖
watch(
  [currentPostId, citedCommentId],
  async ([id], [previousId]) => {
    if (!active()) return;
    commentViewRevision++;
    commentToDelete.value = null;
    comments.value = [];
    if (id !== previousId) {
      clearInteractions();
      relatedKind.value = 'replies';
      detailTab.value = 'comments';
      tweet.value = null;
      await loadPageData();
      openReplyFromRoute();
    } else {
      await Promise.all([
        loadComments(),
        ...(citedCommentId.value === undefined ? [loadRelatedPosts(true)] : [])
      ]);
    }
  }
);

// 路由查询参数 reply 变化时按需唤起回复帖编辑器弹窗
watch(
  () => route.query.reply,
  () => {
    openReplyFromRoute();
  }
);

/** 同步修补主帖与关联帖列表中同 ID 帖子的本地状态（如点赞、收藏、乐观转发计数） */
function patchTweetItem(
  postId: number,
  updater: (post: PostVM) => PostVM
): void {
  if (tweet.value?.id === postId) {
    tweet.value = updater(tweet.value);
  }

  const replyIndex = relatedPosts.value.findIndex(
    item => item.id === postId
  );
  const reply = relatedPosts.value[replyIndex];
  if (replyIndex >= 0 && reply) {
    relatedPosts.value[replyIndex] = updater(reply);
  }
}

/** 从关联回复/转发列表中移除已删除的帖子并同步扣减总数 */
function removeRelatedPost(postId: number): void {
  const originalCount = relatedPosts.value.length;
  relatedPosts.value = relatedPosts.value.filter(
    item => item.id !== postId
  );
  if (relatedPosts.value.length !== originalCount) {
    relatedTotal.value = Math.max(relatedTotal.value - 1, 0);
  }
}

/** 删除帖子：若删除的是下方关联帖仅局部移出列表；若删除的是当前主帖则返回用户首页时间线 */
async function handleDeleteTweet(tweetId: number) {
  const valid = currentPage();
  if (!valid()) return;
  try {
    await v2DeletePost(tweetId);
    if (!valid()) return;
    toast.success(t('post.feedback.deleted'));
    if (tweet.value?.id !== tweetId) {
      removeRelatedPost(tweetId);
      return;
    }
    const rootPath = localePath(
      `/tweet/home/${preferenceStore.preferences.user.id}`
    );
    await navigateTo(rootPath);
  } catch (error) {
    if (!valid()) return;
    const message =
      error instanceof Error ? error.message : t('common.unknownError');
    toast.error(t('post.feedback.deleteFailed'), {
      description: message
    });
  }
}

/** 将 PostVM 精简为回复编辑器所需的被回复帖预览对象 */
function mapPostVmToPreview(post: PostVM): PreviewPostVM {
  return {
    id: post.id,
    author: {
      name: post.author.name,
      username: post.author.username,
      avatarUrl: post.author.avatarUrl
    },
    content: post.content
  };
}

/** 打开针对指定帖子的回复帖编写弹窗 */
function handleReplyTweet(tweetItem: PostVM): void {
  if (!active()) return;
  selectedTweetForReply.value = mapPostVmToPreview(tweetItem);
  isReplyComposerOpen.value = true;
}

/** 打开针对指定帖子的转发/引用弹窗 */
function handleRetweetTweet(tweetItem: PostVM): void {
  if (!active()) return;
  selectedTweetForRetweet.value = tweetItem;
  isRetweetModalOpen.value = true;
}

/**
 * 提交转发：通过 beginRepost 先做乐观计数递增并记录回滚闭包；
 * 成功后刷新主帖与关联流，失败时回滚计数并区分未确认异常提示用户。
 */
async function handleSubmitRetweet({
  content,
  originalTweetId
}: {
  content: string;
  originalTweetId: number;
}) {
  const valid = currentPage();
  if (!valid()) return;
  if (isSubmittingRetweet.value) return;
  isSubmittingRetweet.value = true;
  const rollback = beginRepost(originalTweetId, patchTweetItem);
  try {
    await v2CreateRetweet(originalTweetId, {
      content,
      visibility: 'public'
    });
    if (!valid()) return;
    toast.success(t('post.feedback.retweeted'));
    await Promise.all([loadTweet(), loadRelatedPosts(true)]);
  } catch (error) {
    if (!valid()) return;
    rollback();
    const message =
      error instanceof UnconfirmedRetweetError
        ? t('post.feedback.retweetUnconfirmed')
        : error instanceof Error
        ? error.message
        : t('post.feedback.retweetFailed');
    toast.error(message);
  } finally {
    if (valid()) {
      isSubmittingRetweet.value = false;
      isRetweetModalOpen.value = false;
    }
  }
}

/** 切换主帖或关联帖点赞状态，并将服务端返回的最新计数同步到页面对应卡片 */
async function handleLikeTweet(
  tweetItem: PostVM,
  action: 'like' | 'unlike'
) {
  const valid = currentPage();
  if (!valid()) return;
  try {
    const result =
      action === 'like'
        ? await v2LikePost(tweetItem.id)
        : await v2UnlikePost(tweetItem.id);
    if (!valid()) return;
    patchTweetItem(tweetItem.id, current => ({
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
    if (valid()) toast.error(t('common.operationFailed'));
  }
}

/** 切换收藏状态并通过可选 settle 回调向按钮组件反馈最终保存结果 */
async function handleBookmarkTweet(
  tweetItem: PostVM,
  action: 'mark' | 'unmark', settle?: (saved?: boolean) => void
) {
  const valid = currentPage();
  if (!valid()) return settle?.();
  try {
    const result =
      action === 'mark'
        ? await v2BookmarkPost(tweetItem.id)
        : await v2UnbookmarkPost(tweetItem.id);
    if (!valid()) return settle?.();
    patchTweetItem(tweetItem.id, current => ({
      ...current,
      viewer: {
        ...current.viewer,
        hasBookmarked: result.isBookmarked
      }
    }));
    settle?.(result.isBookmarked);
  } catch {
    settle?.();
    if (valid()) toast.error(t('common.operationFailed'));
  }
}

/** 接收 B21 收藏夹选择弹窗回传的收藏状态变更，保持主帖卡片图标状态同步 */
function onB21BookmarkChanged(payload: { postId: number; isBookmarked?: boolean }): void {
  if (!active() || typeof payload.isBookmarked !== 'boolean') return;
  const bookmarked = payload.isBookmarked;
  patchTweetItem(payload.postId, current => ({
    ...current,
    viewer: {
      ...current.viewer,
      hasBookmarked: bookmarked
    }
  }));
}

/**
 * 切换评论点赞状态：
 * 使用 pendingCommentLikeIds 阻止同评论并发请求，校验返回的 commentId 一致性；
 * 若服务端返回 404（评论已删除），立即从本地列表中清理该幽灵评论。
 */
async function handleLikeTweetComment(
  commentId: number,
  action: 'likeComment' | 'unlikeComment'
) {
  const valid = currentPage();
  if (!valid() || pendingCommentLikeIds.value.has(commentId)) return;
  pendingCommentLikeIds.value.add(commentId);
  try {
    const result =
      action === 'likeComment'
        ? await v2LikeComment(commentId)
        : await v2UnlikeComment(commentId);
    if (!valid()) return;
    if (result.commentId !== commentId) {
      throw new Error('Invalid comment like response');
    }
    const index = comments.value.findIndex(
      item => item.id === commentId
    );
    if (index !== -1) {
      const currentComment = comments.value[index];
      if (!currentComment) return;
      comments.value[index] = {
        ...currentComment,
        viewer: {
          ...currentComment.viewer,
          hasLiked: result.isLiked
        },
        counts: {
          ...currentComment.counts,
          likes: result.likesCount
        }
      };
    }
  } catch (error) {
    if (!valid()) return;
    if (typeof error === 'object' && error !== null &&
        'statusCode' in error && error.statusCode === 404) {
      comments.value = comments.value.filter(item => item.id !== commentId);
    }
    toast.error(t('comment.feedback.likeFailed'));
  } finally {
    pendingCommentLikeIds.value.delete(commentId);
  }
}

/** 发表一级主帖评论，提交后重新拉取评论列表对齐服务端排序与元数据 */
async function handleTweetComment(content: string) {
  const valid = currentPage();
  if (!valid() || !tweet.value) return;
  try {
    await v2CreateComment(tweet.value.id, {
      content,
      parentCommentId: null
    });
    if (valid()) await loadComments();
  } catch {
    if (valid()) toast.error(t('comment.feedback.sendFailed'));
  }
}

/** 发表楼中楼评论回复，返回布尔值供 CommentSection 决定是否清空并收起回复输入框 */
async function handleReplyTweetComment(
  parentCommentId: number,
  content: string
): Promise<boolean> {
  const valid = currentPage();
  if (!valid() || !tweet.value) return false;
  try {
    await v2CreateComment(tweet.value.id, {
      content,
      parentCommentId
    });
    if (!valid()) return false;
    toast.success(t('comment.feedback.replySubmitted'));
    await loadComments();
    return true;
  } catch {
    if (valid()) toast.error(t('comment.feedback.sendFailed'));
    return false;
  }
}

/** 校验当前用户拥有该评论的删除权限（viewer.canDelete）后打开删除确认弹窗 */
function requestCommentDelete(commentId: string | number) {
  const id = Number(commentId);
  if (!active() || deletingComment.value ||
      !comments.value.some(comment => comment.id === id && comment.viewer.canDelete)) {
    return;
  }
  commentToDelete.value = id;
}

/** 从本地移除已删除评论，并递增 commentsRevision 使在途旧评论查询结果失效 */
function removeDeletedComment(id: number) {
  commentsRevision++;
  commentPending.value = false;
  comments.value = comments.value.filter(comment => comment.id !== id);
}

/** 确认删除评论：二次核验视图上下文与删除权限；若接口返回 404 亦同步移除本地残留条目 */
async function confirmCommentDelete() {
  const id = commentToDelete.value;
  const pageValid = currentPage();
  const cited = citedCommentId.value;
  const revision = commentViewRevision;
  const valid = () => pageValid() && citedCommentId.value === cited &&
    commentViewRevision === revision;
  if (id === null || deletingComment.value || !valid() ||
      !comments.value.some(comment => comment.id === id && comment.viewer.canDelete)) {
    return;
  }
  deletingComment.value = true;
  try {
    await v2DeleteComment(id);
    if (!valid()) return;
    removeDeletedComment(id);
    toast.success(t('comment.feedback.deleted'));
  } catch (error) {
    if (!valid()) return;
    if (typeof error === 'object' && error !== null &&
        'statusCode' in error && error.statusCode === 404) {
      removeDeletedComment(id);
    }
    toast.error(t('comment.feedback.deleteFailed'));
  } finally {
    deletingComment.value = false;
    commentToDelete.value = null;
  }
}

/** 当路由携带 ?reply=1 且主帖已就绪时自动弹出回复帖编辑器 */
function openReplyFromRoute(): void {
  if (!active() || !tweet.value || route.query.reply !== '1') return;
  if (isReplyComposerOpen.value) return;
  handleReplyTweet(tweet.value);
}

/** 关闭回复帖编辑器弹窗并清空被回复目标预览 */
function closeReplyComposer(): void {
  isReplyComposerOpen.value = false;
  selectedTweetForReply.value = null;
}

/** 提交独立回复帖（replyToPostId 指向目标帖），成功后重置编辑器并刷新主帖与回复列表 */
async function handleSubmitPostReply(
  submitForm: CreatePostFormVM
): Promise<void> {
  const valid = currentPage();
  const target = selectedTweetForReply.value;
  if (!valid() || !target || isSubmittingReplyPost.value) return;

  isSubmittingReplyPost.value = true;
  try {
    await v2CreatePost({
      ...submitForm,
      replyToPostId: target.id,
      repostOfPostId: null,
      quotedPostId: null
    });
    if (!valid()) return;
    toast.success(t('post.feedback.replied'));
    replyComposerRef.value?.reset();
    isReplyComposerOpen.value = false;
    selectedTweetForReply.value = null;
    await Promise.all([loadTweet(), loadRelatedPosts(true)]);
  } catch (error) {
    if (!valid()) return;
    if (error instanceof UnconfirmedPostError) {
      toast.error(t('post.feedback.postUnconfirmed'));
    } else {
      toast.error(t('post.feedback.replyFailed'), {
        description: error instanceof Error ? error.message : undefined
      });
    }
  } finally {
    if (valid()) isSubmittingReplyPost.value = false;
  }
}

</script>

<template>
  <div class="min-w-0">
    <!-- 页面阅读进度条与吸顶返回顶栏 -->
    <ReadingProgressBar v-if="tweet" />
    <header
      class="sticky top-0 z-20 flex h-14 items-center gap-3 bg-background/90 px-3 backdrop-blur-xl sm:px-0"
    >
      <button
        type="button"
        class="pressable inline-flex size-9 items-center justify-center rounded-full text-foreground transition-colors hover:bg-accent"
        :aria-label="t('post.detail.headerTitle')"
        @click="router.back()"
      >
        <ArrowLeft class="size-5" />
      </button>
      <h1 class="truncate text-[18px] font-semibold tracking-tight text-foreground">
        {{ t('post.detail.headerTitle') }}
      </h1>
    </header>

    <!-- 详情主内容五态切换：会话过期 / 主帖骨架 / 加载失败重试 / 主帖详情与互动区 / 不可用空态 -->
    <p v-if="expired" role="status" class="px-3 py-6 text-sm text-muted-foreground sm:px-0">
      {{ t('visibility.sessionChanged') }}
    </p>
    <div v-else-if="tweetPending" class="px-3 pt-2 sm:px-0">
      <TweetCardSkeleton />
    </div>

    <div
      v-else-if="tweetError"
      class="px-3 py-4 sm:px-0"
    >
      <div
        class="flex flex-col items-center justify-center gap-3 rounded-[20px] bg-card py-12 text-center"
      >
        <span
          class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10"
        >
          <AlertTriangle class="h-5 w-5 text-rose-500" />
        </span>
        <div class="grid gap-1">
          <p class="text-sm font-medium">
            {{ t('post.feed.loadFailed') }}
          </p>
          <p class="text-xs text-muted-foreground">
            {{ tweetError }}
          </p>
        </div>
        <Button variant="secondary" class="rounded-full" @click="loadTweet">{{ t('common.retry') }}</Button>
      </div>
    </div>

    <div v-else-if="tweet" class="space-y-3 px-3 pt-1 pb-12 sm:px-0">
      <TweetCard
        :tweet="tweet"
        focused
        @delete-tweet="handleDeleteTweet"
        @reply-tweet="handleReplyTweet"
        @retweet-tweet="handleRetweetTweet"
        @like-tweet="handleLikeTweet"
        @bookmark-tweet="handleBookmarkTweet"
      >
        <template
          v-if="preferenceStore.isLoggedIn && tweet.id === currentPostId"
          #likers-stat
        >
          <PostLikersDialog
            :key="currentPostId"
            :post-id="currentPostId"
          >
            <template #trigger>
              <button
                type="button"
                class="pressable inline-flex items-center gap-1 rounded-sm hover:underline"
              >
                <strong class="font-semibold tabular-nums text-foreground">
                  {{ tweet.counts.likes }}
                </strong>
                <span class="text-muted-foreground">{{ t('post.detail.likesLabel') }}</span>
              </button>
            </template>
          </PostLikersDialog>
        </template>
      </TweetCard>

      <!-- 登录后扩展动作条：撰写回复帖、AI 讨论摘要、B21 收藏夹与修订历史、B23 AI 阅读工具、B31 讨论串视图 -->
      <div
        v-if="preferenceStore.isLoggedIn && tweet.id === currentPostId"
        class="flex flex-wrap items-center gap-2 pt-0.5"
      >
        <button
          type="button"
          class="pressable inline-flex items-center gap-1.5 rounded-xl bg-[var(--primary-soft)] px-3.5 py-2 text-xs font-semibold text-primary transition-colors hover:opacity-85"
          @click="handleReplyTweet(tweet)"
        >
          <CornerDownLeft class="size-3.5" />
          <span>{{ t('post.detail.writeReplyPost') }}</span>
        </button>
        <button
          v-if="tweet.visibility === 'public' && tweet.content.trim() && citedCommentId === undefined"
          type="button"
          class="pressable inline-flex items-center gap-1.5 rounded-xl bg-secondary px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          :disabled="summaryPending"
          @click="openDiscussionSummary"
        >
          <Sparkles class="size-3.5" />
          <span>{{ t(summaryPending ? 'common.loading' : 'aiWriting.summarizePost') }}</span>
        </button>
        <BookmarkCollectionPickerDialog
          v-if="b21Enabled"
          :post-id="currentPostId"
          @changed="onB21BookmarkChanged"
        />
        <PostRevisionsDialog
          v-if="b21Enabled"
          :post-id="currentPostId"
        />
        <AiPostReadingTools
          v-if="b23AiReadingEnabled"
          :post-id="tweet.id"
          :content="tweet.content"
        />
        <button
          v-if="b31ClientEnabled"
          type="button"
          class="pressable inline-flex items-center gap-1.5 rounded-xl bg-secondary px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
          @click="b31ThreadViewOpen = true"
        >
          <MessageSquare class="size-3.5 text-primary" />
          <span>{{ t('b31.thread.viewAction') }}</span>
        </button>
      </div>

      <!-- 详情页辅助模态框组：B31 讨论串弹窗、转发弹窗、回复帖编辑器弹窗 -->
      <B31PostThreadDialog
        v-if="b31ClientEnabled"
        v-model:open="b31ThreadViewOpen"
        mode="view"
        :post-id="tweet.id"
      />

      <RetweetModal
        v-if="selectedTweetForRetweet"
        v-model:open="isRetweetModalOpen"
        :tweet="selectedTweetForRetweet"
        :is-submitting="isSubmittingRetweet"
        @submit-retweet="handleSubmitRetweet"
      />
      <Dialog v-model:open="isReplyComposerOpen">
        <DialogContent
          class="flex max-h-[88vh] max-w-2xl flex-col overflow-hidden rounded-[24px] border-0 bg-card p-0"
        >
          <DialogHeader
            class="border-b border-[var(--divider)] px-5 py-4"
          >
            <div class="flex items-start gap-3">
              <span
                class="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-secondary text-primary"
              >
                <MessageSquare class="h-3.5 w-3.5" />
              </span>
              <div class="min-w-0 grid gap-1">
                <DialogTitle
                  class="text-base font-semibold tracking-tight"
                >
                  {{ t('post.replies.composeTitle') }}
                </DialogTitle>
                <DialogDescription class="text-xs">
                  {{ t('post.replies.composeDescription') }}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <div class="overflow-y-auto px-5 py-4">
            <TweetComposer
              v-if="selectedTweetForReply"
              ref="replyComposerRef"
              :reply-to="selectedTweetForReply"
              :is-submitting="isSubmittingReplyPost"
              @clear-reply="closeReplyComposer"
              @open-reply-dialog="isReplyComposerOpen = true"
              @submit="handleSubmitPostReply"
            />
          </div>
        </DialogContent>
      </Dialog>

      <!-- 三标签互动区（评论 / 回复帖 / 转发帖），仅在登录且非单评论聚焦视图时展示切换栏 -->
      <section v-if="preferenceStore.isLoggedIn && citedCommentId === undefined" class="space-y-3 pt-1">
        <div
          role="tablist"
          class="flex items-center rounded-full bg-secondary p-[3px]"
        >
          <button
            type="button"
            role="tab"
            :aria-selected="detailTab === 'comments'"
            :aria-pressed="detailTab === 'comments'"
            class="flex-1 rounded-full py-2 text-center text-[13.5px] transition-all duration-200"
            :class="detailTab === 'comments' ? 'bg-card font-semibold text-foreground shadow-xs dark:shadow-none' : 'font-medium text-muted-foreground hover:text-foreground'"
            @click="detailTab = 'comments'"
          >
            <span>{{ t('comment.title') }}</span>
            <span
              v-if="comments.length > 0"
              class="ml-1.5 text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
            >
              ({{ comments.length }})
            </span>
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="detailTab === 'replies'"
            :aria-pressed="detailTab === 'replies'"
            class="flex-1 rounded-full py-2 text-center text-[13.5px] transition-all duration-200"
            :class="detailTab === 'replies' ? 'bg-card font-semibold text-foreground shadow-xs dark:shadow-none' : 'font-medium text-muted-foreground hover:text-foreground'"
            @click="detailTab = 'replies'; selectRelatedKind('replies')"
          >
            <span>{{ t('post.replies.title') }}</span>
            <span
              v-if="detailTab === 'replies' && relatedTotal > 0"
              class="ml-1.5 text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
            >
              ({{ relatedTotal }})
            </span>
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="detailTab === 'retweets'"
            :aria-pressed="detailTab === 'retweets'"
            class="flex-1 rounded-full py-2 text-center text-[13.5px] transition-all duration-200"
            :class="detailTab === 'retweets' ? 'bg-card font-semibold text-foreground shadow-xs dark:shadow-none' : 'font-medium text-muted-foreground hover:text-foreground'"
            @click="detailTab = 'retweets'; selectRelatedKind('retweets')"
          >
            <span>{{ t('post.reposts.title') }}</span>
            <span
              v-if="detailTab === 'retweets' && relatedTotal > 0"
              class="ml-1.5 text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
            >
              ({{ relatedTotal }})
            </span>
          </button>
        </div>

        <template v-if="detailTab !== 'comments'">

        <!-- 关联回复/转发帖列表四态区：骨架屏 / 错误 / 列表 / 空态 -->
        <div
          v-if="relatedPending && relatedPosts.length === 0"
          class="space-y-3"
        >
          <TweetCardSkeleton v-for="i in 2" :key="i" />
        </div>

        <div
          v-else-if="relatedError && relatedPosts.length === 0"
          class="flex flex-col items-center justify-center gap-2 rounded-[20px] bg-card py-10 text-center"
        >
          <span
            class="flex h-11 w-11 items-center justify-center rounded-full bg-rose-500/10"
          >
            <AlertTriangle class="h-5 w-5 text-rose-500" />
          </span>
          <div class="grid gap-1">
            <p class="text-sm font-medium">
              {{ t('post.replies.loadFailed') }}
            </p>
            <p class="text-xs text-muted-foreground">{{ relatedError }}</p>
          </div>
        </div>

        <TweetList
          v-else-if="relatedPosts.length > 0"
          :tweets="relatedPosts"
          :show-relation-context="false"
          class="-mx-3 sm:mx-0"
          @delete-tweet="handleDeleteTweet"
          @reply-tweet="handleReplyTweet"
          @retweet-tweet="handleRetweetTweet"
          @like-tweet="handleLikeTweet"
          @bookmark-tweet="handleBookmarkTweet"
        />

        <AppEmptyState
          v-else
          :title="t(relatedKind === 'replies' ? 'post.replies.empty' : 'post.reposts.empty')"
          compact
        />

        <div
          v-if="relatedPosts.length > 0 || relatedHasNext"
          class="grid gap-2 py-2 empty:hidden"
        >
          <p
            v-if="relatedError"
            class="text-center text-xs text-destructive"
          >
            {{ relatedError }}
          </p>
          <Button
            v-if="relatedHasNext"
            variant="secondary"
            class="mx-auto h-9 rounded-full"
            :disabled="relatedPending"
            @click="loadMoreRelatedPosts"
          >
            <Loader2
              v-if="relatedPending"
              class="h-3.5 w-3.5 animate-spin"
            />
            {{
              relatedPending
                ? t('post.replies.loading')
                : t(relatedError ? 'common.retry' : relatedKind === 'replies' ? 'post.replies.loadMore' : 'post.reposts.loadMore')
            }}
          </Button>
        </div>
        </template>
      </section>

      <!-- 评论视图：单评论引用模式或未登录时始终显示，普通登录态随 detailTab 切换 -->
      <div v-show="detailTab === 'comments' || citedCommentId !== undefined || !preferenceStore.isLoggedIn">
        <div v-if="citedCommentId !== undefined" class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p v-if="!commentPending && !commentError && !comments.length" role="status">{{ t('aiKnowledge.citedCommentMissing') }}</p>
        <NuxtLink :to="localePath(`/tweet/${currentPostId}`)" class="text-sm text-primary underline">{{ t('aiKnowledge.allComments') }}</NuxtLink>
      </div>
      <div v-if="commentPending" class="px-4 py-6" role="status">
        <Loader2 class="h-5 w-5 animate-spin" :aria-label="t('common.loading')" />
      </div>
      <div v-else-if="commentError" class="grid justify-items-start gap-2 rounded-[20px] bg-card p-6">
        <p role="alert">{{ t('comment.feedback.loadFailed') }}</p>
        <Button variant="secondary" class="rounded-full" @click="loadComments">{{ t('common.retry') }}</Button>
      </div>
      <CommentSection
        v-else
        :comments="comments"
        :post-id="tweet.id"
        :show-header="citedCommentId !== undefined || !preferenceStore.isLoggedIn"
        :pending-like-ids="pendingCommentLikeIds"
        @like-comment="handleLikeTweetComment"
        :submit-reply="handleReplyTweetComment"
        enable-delete
        @delete-comment="requestCommentDelete"
        @send-reply="handleTweetComment"
      />
      </div>
      <!-- 评论删除二次确认弹窗（提交期间禁止遮罩关闭） -->
      <Dialog
        :open="commentToDelete !== null"
        @update:open="open => { if (!open && !deletingComment) commentToDelete = null; }"
      >
        <DialogContent class="rounded-[24px] border-0 bg-card">
          <DialogHeader>
            <DialogTitle>{{ t('comment.deleteConfirmTitle') }}</DialogTitle>
            <DialogDescription>{{ t('comment.deleteConfirmBody') }}</DialogDescription>
          </DialogHeader>
          <div class="flex justify-end gap-2">
            <Button variant="secondary" class="rounded-full" :disabled="deletingComment" @click="commentToDelete = null">
              {{ t('common.cancel') }}
            </Button>
            <Button variant="destructive" class="rounded-full" :disabled="deletingComment" @click="confirmCommentDelete">
              {{ t('comment.delete') }}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>

    <div
      v-else
      class="px-3 py-4 sm:px-0"
    >
      <div
        class="flex flex-col items-center justify-center gap-2 rounded-[20px] bg-card py-12 text-center"
      >
        <span
          class="flex h-12 w-12 items-center justify-center rounded-full bg-secondary"
        >
          <Inbox class="h-5 w-5 text-muted-foreground" />
        </span>
        <p class="text-sm text-muted-foreground">
          {{ t('post.feed.unavailable') }}
        </p>
      </div>
    </div>
  </div>
</template>
