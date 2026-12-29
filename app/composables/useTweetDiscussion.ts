import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { CommentVM, PostVM, PreviewPostVM } from '@/services';
import {
  v2CreateComment, v2DeleteComment, v2GetPost, v2LikeComment, v2ListComments, v2ListPostReplies,
  v2ListPostRetweets, v2UnlikeComment
} from '@/services';
import type TweetComposer from '@/components/TweetComposer.vue';
import { isB21BookmarksRevisionsEnabled } from '@/api/v2/b21-bookmarks-revisions';
import { toast } from 'vue-sonner';
import { useRoute } from 'vue-router';
import { usePreferenceStore } from '~/stores/user';
import { authQueueFor } from '@/services/auth-request-queue';
import { prepareDiscussion, stageDiscussionDraft } from '@/utils/ai-discussion-draft';
import { isB23AiReadingEnabled } from '@/utils/b23-ai-reading';

export type TweetDiscussion = ReturnType<typeof useTweetDiscussion>;

export function useTweetDiscussion() {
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
      const postId = post.id;
      const review = await prepareDiscussion(postId, seen,
        async () => (await app.runWithContext(() =>
          v2ListComments(postId, { page: 1, pageSize: 20, sort: 'oldest' }))).items,
        () => app.runWithContext(() => v2GetPost(postId)), valid);
      if (!review || !valid()) return;
      const path = localePath('/ai/writing');
      const cancel = stageDiscussionDraft(app, auth.revision, review, auth);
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

  return {
    t, localePath, preferenceStore, router, b23AiReadingEnabled, expired, b21Enabled,
    currentPostId, citedCommentId, tweet, comments, pendingCommentLikeIds, commentToDelete,
    deletingComment, relatedPosts, relatedKind, detailTab, detailTabTransition, tweetPending,
    commentPending, summaryPending, relatedPending, tweetError, commentError, relatedError,
    relatedTotal, relatedHasNext, isRetweetModalOpen, selectedTweetForRetweet,
    isSubmittingRetweet, isReplyComposerOpen, selectedTweetForReply, isSubmittingReplyPost,
    replyComposerRef, active, currentPage, openDiscussionSummary, loadTweet, loadComments,
    loadRelatedPosts, loadMoreRelatedPosts, selectDetailTab, handleReplyTweet,
    handleLikeTweetComment, handleTweetComment, handleReplyTweetComment, requestCommentDelete,
    confirmCommentDelete, closeReplyComposer
  };
}
