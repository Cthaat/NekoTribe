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
  v2UpdatePost,
} from '@/services';
import type { V2PostVisibility } from '@/types/v2';
import SpringSegmentedControl from '@/components/motion/SpringSegmentedControl.vue';
import { Textarea } from '@/components/ui/textarea';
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
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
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
  Pencil,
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
const b23AiReadingEnabled = computed(() =>
  isB23AiReadingEnabled(useRuntimeConfig().public)
);
const b31ClientEnabled = computed(() =>
  isB31ClientEnabled(useRuntimeConfig().public)
);
const b31ThreadViewOpen = ref(false);
const editDialogOpen = ref(false);
const editContent = ref('');
const editVisibility = ref<V2PostVisibility>('public');
const editSaving = ref(false);

const canEditTweet = computed(() =>
  Boolean(
    preferenceStore.isLoggedIn &&
    tweet.value &&
    tweet.value.id === currentPostId.value &&
    tweet.value.viewer.canDelete &&
    tweet.value.author.id === preferenceStore.preferences.user.id
  )
);

const editVisibilityOptions = computed(() => [
  { value: 'public', label: t('post.composer.visibility.public') },
  { value: 'followers', label: t('post.composer.visibility.followers') },
  { value: 'private', label: t('post.composer.visibility.private') }
]);

function openEditDialog(): void {
  if (!tweet.value || !canEditTweet.value) return;
  editContent.value = tweet.value.content;
  const vis = tweet.value.visibility;
  editVisibility.value = vis === 'followers' || vis === 'private' ? vis : 'public';
  editDialogOpen.value = true;
}

async function submitPostEdit(): Promise<void> {
  if (!tweet.value || !canEditTweet.value || editSaving.value) return;
  const trimmed = editContent.value.trim();
  if (!trimmed) return;
  const valid = currentPage();
  editSaving.value = true;
  try {
    const updated = await v2UpdatePost(tweet.value.id, {
      content: trimmed,
      visibility: editVisibility.value
    });
    if (!valid()) return;
    tweet.value = updated;
    editDialogOpen.value = false;
    toast.success(t('account.posts.feedback.saved'));
  } catch {
    if (valid()) toast.error(t('account.posts.feedback.saveFailed'));
  } finally {
    editSaving.value = false;
  }
}
const owner = auth.revision;
const expired = ref(auth.isIdentityChanging);
const runtimeConfig = useRuntimeConfig();
const b21Enabled = computed(() =>
  isB21BookmarksRevisionsEnabled(runtimeConfig.public.b21BookmarksRevisionsEnabled)
);

const currentPostId = computed(() => Number(route.params.id));
const citedCommentId = computed(() => {
  const value = route.query.comment;
  return typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) &&
    value.trim() === value && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
});
const tweet = ref<PostVM | null>(null);
const comments = ref<CommentVM[]>([]);
const pendingCommentLikeIds = ref(new Set<number>());
const commentToDelete = ref<number | null>(null);
const deletingComment = ref(false);
const relatedPosts = ref<PostVM[]>([]);
type RelatedPostKind = 'replies' | 'retweets';
type DetailSectionTab = 'comments' | 'replies' | 'retweets';
const relatedKind = ref<RelatedPostKind>('replies');
const detailTab = ref<DetailSectionTab>('comments');
const detailTabOrder: readonly DetailSectionTab[] = ['comments', 'replies', 'retweets'];
const detailTabTransition = ref<'tab-slide-forward' | 'tab-slide-back'>('tab-slide-forward');
const tweetPending = ref(true);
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

function active(): boolean {
  return !expired.value && !auth.isIdentityChanging && auth.revision === owner;
}

function currentPage() {
  const post = currentPostId.value;
  return () => active() && currentPostId.value === post;
}

async function openDiscussionSummary(): Promise<void> {
  const post = tweet.value;
  if (!active() || !preferenceStore.isLoggedIn || post?.id !== currentPostId.value ||
      post.visibility !== 'public' || citedCommentId.value !== undefined || summaryPending.value) return;
  const page = currentPage();
  const view = commentViewRevision;
  const source = tweetRevision;
  const valid = () => page() && view === commentViewRevision &&
    source === tweetRevision && citedCommentId.value === undefined;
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

function clearInteractions() {
  commentToDelete.value = null;
  closeReplyComposer();
  isRetweetModalOpen.value = false;
  selectedTweetForRetweet.value = null;
  isSubmittingRetweet.value = false;
  isSubmittingReplyPost.value = false;
}

function expire() {
  expired.value = true;
  tweet.value = null;
  comments.value = [];
  relatedPosts.value = [];
  clearInteractions();
}

let stopAuth: (() => void) | undefined;
onMounted(() => {
  stopAuth = auth.subscribe(() => {
    if (!active()) expire();
  });
  if (!active()) {
    expire();
    return;
  }
  void loadPageData().then(() => {
    openReplyFromRoute();
  });
});
onBeforeUnmount(() => {
  stopAuth?.();
  expired.value = true;
});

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

async function loadMoreRelatedPosts(): Promise<void> {
  await loadRelatedPosts(false);
}

function selectRelatedKind(kind: RelatedPostKind) {
  if (relatedKind.value === kind) return;
  relatedKind.value = kind;
  void loadRelatedPosts();
}

function selectDetailTab(value: string | number) {
  if (value !== 'comments' && value !== 'replies' && value !== 'retweets') return;
  const prevIdx = detailTabOrder.indexOf(detailTab.value);
  const nextIdx = detailTabOrder.indexOf(value);
  if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
    detailTabTransition.value = nextIdx > prevIdx ? 'tab-slide-forward' : 'tab-slide-back';
  }
  detailTab.value = value;
  if (value === 'replies' || value === 'retweets') {
    selectRelatedKind(value);
  }
}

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

async function loadPageData(): Promise<void> {
  await Promise.all([
    loadTweet(),
    loadComments(),
    ...(citedCommentId.value === undefined ? [loadRelatedPosts(true)] : [])
  ]);
}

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

watch(
  () => route.query.reply,
  () => {
    openReplyFromRoute();
  }
);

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

function removeRelatedPost(postId: number): void {
  const originalCount = relatedPosts.value.length;
  relatedPosts.value = relatedPosts.value.filter(
    item => item.id !== postId
  );
  if (relatedPosts.value.length !== originalCount) {
    relatedTotal.value = Math.max(relatedTotal.value - 1, 0);
  }
}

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

function handleReplyTweet(tweetItem: PostVM): void {
  if (!active()) return;
  selectedTweetForReply.value = mapPostVmToPreview(tweetItem);
  isReplyComposerOpen.value = true;
}

function handleRetweetTweet(tweetItem: PostVM): void {
  if (!active()) return;
  selectedTweetForRetweet.value = tweetItem;
  isRetweetModalOpen.value = true;
}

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

function requestCommentDelete(commentId: string | number) {
  const id = Number(commentId);
  if (!active() || deletingComment.value ||
      !comments.value.some(comment => comment.id === id && comment.viewer.canDelete)) {
    return;
  }
  commentToDelete.value = id;
}

function removeDeletedComment(id: number) {
  commentsRevision++;
  commentPending.value = false;
  comments.value = comments.value.filter(comment => comment.id !== id);
}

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

function openReplyFromRoute(): void {
  if (!active() || !tweet.value || route.query.reply !== '1') return;
  if (isReplyComposerOpen.value) return;
  handleReplyTweet(tweet.value);
}

function closeReplyComposer(): void {
  isReplyComposerOpen.value = false;
  selectedTweetForReply.value = null;
}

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
  <div class="mx-auto w-full max-w-3xl min-w-0 px-3 py-4 pb-12 sm:px-6 sm:py-5">
    <ReadingProgressBar v-if="tweet" />
    <header class="mb-3 flex items-center gap-2">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        class="size-8 shrink-0"
        :aria-label="t('post.detail.headerTitle')"
        @click="router.back()"
      >
        <ArrowLeft class="size-4" />
      </Button>
      <h1 class="truncate text-lg font-semibold tracking-tight text-foreground">
        {{ t('post.detail.headerTitle') }}
      </h1>
    </header>

    <p v-if="expired" role="status" class="py-6 text-sm text-muted-foreground">
      {{ t('visibility.sessionChanged') }}
    </p>
    <div v-else-if="tweetPending" class="pt-2">
      <TweetCardSkeleton />
    </div>

    <div
      v-else-if="tweetError"
      class="py-4"
    >
      <div
        class="flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card py-12 text-center shadow-xs"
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
        <Button variant="outline" size="sm" @click="loadTweet">{{ t('common.retry') }}</Button>
      </div>
    </div>

    <div v-else-if="tweet" class="space-y-3 pt-1">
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

      <div
        v-if="preferenceStore.isLoggedIn && tweet.id === currentPostId"
        class="flex flex-wrap items-center gap-1 rounded-xl border border-border/70 bg-card/60 p-2"
      >
        <Button
          type="button"
          variant="secondary"
          size="sm"
          class="h-8 gap-1 px-2 text-xs"
          @click="handleReplyTweet(tweet)"
        >
          <CornerDownLeft class="size-3.5 text-primary" />
          <span>{{ t('post.detail.writeReplyPost') }}</span>
        </Button>
        <Button
          v-if="tweet.visibility === 'public' && tweet.content.trim() && citedCommentId === undefined"
          type="button"
          variant="outline"
          size="sm"
          class="h-8 gap-1 px-2 text-xs"
          :disabled="summaryPending"
          @click="openDiscussionSummary"
        >
          <Sparkles class="size-3.5 text-primary" />
          <span>{{ t(summaryPending ? 'common.loading' : 'aiWriting.summarizePost') }}</span>
        </Button>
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
        <Button
          v-if="canEditTweet"
          type="button"
          variant="outline"
          size="sm"
          class="h-8 gap-1 px-2 text-xs shadow-none"
          @click="openEditDialog"
        >
          <Pencil class="size-3.5" />
          <span>{{ t('post.actions.edit') }}</span>
        </Button>
        <Button
          v-if="b31ClientEnabled"
          type="button"
          variant="outline"
          size="sm"
          class="h-8 gap-1 px-2 text-xs"
          @click="b31ThreadViewOpen = true"
        >
          <MessageSquare class="size-3.5 text-primary" />
          <span>{{ t('b31.thread.viewAction') }}</span>
        </Button>
      </div>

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
          class="flex max-h-[88vh] max-w-2xl flex-col overflow-hidden rounded-xl border border-border/80 bg-card p-0"
        >
          <DialogHeader
            class="border-b border-[var(--divider)] px-5 py-4"
          >
            <div class="flex items-start gap-3">
              <span
                class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-secondary text-primary"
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

      <section class="space-y-4 pt-2">
        <Tabs
          v-if="preferenceStore.isLoggedIn && citedCommentId === undefined"
          :model-value="detailTab"
          class="w-full"
          @update:model-value="selectDetailTab"
        >
          <TabsList variant="underline" class="gap-6">
            <TabsTrigger value="comments" class="flex-none gap-1.5 rounded-none px-1 py-2.5 text-sm">
              <span>{{ t('comment.title') }}</span>
              <span
                v-if="comments.length > 0"
                class="text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
              >
                {{ comments.length }}
              </span>
            </TabsTrigger>
            <TabsTrigger value="replies" class="flex-none gap-1.5 rounded-none px-1 py-2.5 text-sm">
              <span>{{ t('post.replies.title') }}</span>
              <span
                v-if="detailTab === 'replies' && relatedTotal > 0"
                class="text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
              >
                {{ relatedTotal }}
              </span>
            </TabsTrigger>
            <TabsTrigger value="retweets" class="flex-none gap-1.5 rounded-none px-1 py-2.5 text-sm">
              <span>{{ t('post.reposts.title') }}</span>
              <span
                v-if="detailTab === 'retweets' && relatedTotal > 0"
                class="text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
              >
                {{ relatedTotal }}
              </span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <Transition :name="detailTabTransition" mode="out-in">
          <div
            v-if="preferenceStore.isLoggedIn && citedCommentId === undefined && detailTab !== 'comments'"
            :key="detailTab"
          >
            <div
              v-if="relatedPending && relatedPosts.length === 0"
              class="space-y-3"
            >
              <TweetCardSkeleton v-for="i in 2" :key="i" />
            </div>

            <div
              v-else-if="relatedError && relatedPosts.length === 0"
              class="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card py-10 text-center shadow-xs"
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
                variant="outline"
                size="sm"
                class="mx-auto"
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
          </div>

          <div v-else key="comments">
            <div v-if="citedCommentId !== undefined" class="mb-3 flex flex-wrap items-center justify-between gap-2">
              <p v-if="!commentPending && !commentError && !comments.length" role="status">{{ t('aiKnowledge.citedCommentMissing') }}</p>
              <NuxtLink :to="localePath(`/tweet/${currentPostId}`)" class="text-sm text-primary underline">{{ t('aiKnowledge.allComments') }}</NuxtLink>
            </div>
            <div v-if="commentPending" class="px-4 py-6" role="status">
              <Loader2 class="h-5 w-5 animate-spin" :aria-label="t('common.loading')" />
            </div>
            <div v-else-if="commentError" class="grid justify-items-start gap-2 rounded-xl border border-border bg-card p-6 shadow-xs">
              <p role="alert">{{ t('comment.feedback.loadFailed') }}</p>
              <Button variant="outline" size="sm" @click="loadComments">{{ t('common.retry') }}</Button>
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
        </Transition>
      </section>
      <Dialog
        :open="commentToDelete !== null"
        @update:open="open => { if (!open && !deletingComment) commentToDelete = null; }"
      >
        <DialogContent class="rounded-xl border border-border/80 bg-card">
          <DialogHeader>
            <DialogTitle>{{ t('comment.deleteConfirmTitle') }}</DialogTitle>
            <DialogDescription>{{ t('comment.deleteConfirmBody') }}</DialogDescription>
          </DialogHeader>
          <div class="flex justify-end gap-2">
            <Button variant="outline" size="sm" :disabled="deletingComment" @click="commentToDelete = null">
              {{ t('common.cancel') }}
            </Button>
            <Button variant="destructive" size="sm" :disabled="deletingComment" @click="confirmCommentDelete">
              {{ t('comment.delete') }}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        :open="editDialogOpen"
        @update:open="open => { if (!open && !editSaving) editDialogOpen = false; }"
      >
        <DialogContent class="rounded-xl border border-border/80 bg-card sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{{ t('post.actions.edit') }}</DialogTitle>
            <DialogDescription>{{ t('account.posts.detailDescription') }}</DialogDescription>
          </DialogHeader>
          <div class="space-y-4">
            <Textarea
              v-model="editContent"
              rows="5"
              maxlength="4000"
              class="resize-y shadow-none"
            />
            <div class="flex flex-wrap items-center justify-between gap-2">
              <SpringSegmentedControl
                v-model="editVisibility"
                :options="editVisibilityOptions"
                :aria-label="t('post.actions.edit')"
              />
              <div class="flex items-center gap-2">
                <Button variant="outline" size="sm" :disabled="editSaving" @click="editDialogOpen = false">
                  {{ t('common.cancel') }}
                </Button>
                <Button size="sm" :disabled="editSaving || !editContent.trim()" @click="submitPostEdit">
                  {{ t('account.posts.save') }}
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>

    <div
      v-else
      class="py-4"
    >
      <div
        class="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card py-12 text-center shadow-xs"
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
