import { computed, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import {
  createGroupPostComment, deleteGroupPostComment, getGroupPost, listGroupPostComments,
  setGroupCommentLikeStatus
} from '@/services/groups';
import type { GroupPost } from '@/types/groups';
import type { CommentVM } from '@/types/posts';
import { authQueueFor } from '@/services/auth-request-queue';
import { prepareDiscussion, stageDiscussionDraft } from '@/utils/ai-discussion-draft';
import type { GroupPostFeed } from '@/composables/useGroupPostFeed';

export type GroupPostDiscussion = ReturnType<typeof useGroupPostDiscussion>;

export function useGroupPostDiscussion(feed: GroupPostFeed) {
  const { t, localePath, app, preferenceStore, posts, patchPost, isNotFound } = feed;
  const router = useRouter();

  const commentDialogOpen = ref(false);
  const commentPost = ref<GroupPost | null>(null);
  const citedComment = ref<number>();
  let commentRequest = 0;
  const commentView = ref(0);
  let pendingCommentView: number | undefined;
  const pendingCommentLikes = ref(new Set<number>());
  const comments = ref<CommentVM[]>([]);
  const commentsLoading = ref(false);
  const commentsFailed = ref(false);
  const summaryPending = ref(false);
  const commentOrder = ['newest', 'oldest', 'popular'] as const;
  const commentSort = ref<(typeof commentOrder)[number]>('newest');
  const commentsPage = ref(0);
  const commentsHasNext = ref(false);

  async function loadCommentsForPost(
    post: GroupPost,
    append = false
  ): Promise<void> {
    if (!post.group) return;
    const target = citedComment.value;
    if (append && (commentsLoading.value || !commentsHasNext.value || target !== undefined)) return;
    const request = ++commentRequest;
    const owner = preferenceStore.authRevision();
    const valid = () => commentDialogOpen.value && commentRequest === request &&
      preferenceStore.isAuthCurrent(owner);
    const next = append ? commentsPage.value + 1 : 1;
    commentsLoading.value = true;
    commentsFailed.value = false;
    if (!append) {
      comments.value = [];
      commentsPage.value = 0;
      commentsHasNext.value = false;
    }
    try {
      const result = await listGroupPostComments(
        post.group.id,
        post.id,
        next,
        target === undefined ? 20 : 1,
        target,
        commentSort.value
      );
      if (!valid()) return;
      const incoming = result.comments.filter(comment =>
        comment.postId === post.id && (target === undefined || comment.id === target));
      comments.value = [...new Map(
        (append ? [...comments.value, ...incoming] : incoming).map(comment => [comment.id, comment])
      ).values()];
      commentsPage.value = next;
      commentsHasNext.value = target === undefined && result.hasNext;
    } catch (caught) {
      if (!valid()) return;
      if (!append) commentsFailed.value = true;
      toast.error(t('comment.feedback.loadFailed'), {
        description:
          caught instanceof Error ? caught.message : undefined
      });
    } finally {
      if (valid()) commentsLoading.value = false;
    }
  }

  async function handleComment(postId: number): Promise<void> {
    const post = posts.value.find(item => item.id === postId);
    if (post) await openCommentPost(post);
  }

  async function openCommentPost(post: GroupPost, commentId?: number): Promise<void> {
    if (!post?.group) return;
    commentView.value++;
    commentPost.value = post;
    commentSort.value = 'newest';
    citedComment.value = commentId;
    comments.value = [];
    commentDialogOpen.value = true;
    await loadCommentsForPost(post);
  }

  function changeCommentSort(value: unknown): void {
    const sort = commentOrder.find(option => option === value);
    const post = commentPost.value;
    if (!post || !sort || sort === commentSort.value) return;
    commentSort.value = sort;
    void loadCommentsForPost(post);
  }

  function showAllComments() {
    if (commentPost.value) void openCommentPost(commentPost.value);
  }

  function currentCommentScope() {
    const post = commentPost.value;
    const target = citedComment.value;
    const owner = preferenceStore.authRevision();
    const view = commentView.value;
    return () => commentDialogOpen.value && view === commentView.value && post === commentPost.value &&
      target === citedComment.value &&
      preferenceStore.isAuthCurrent(owner);
  }

  const canSummarizeDiscussion = computed(() =>
    preferenceStore.isLoggedIn && citedComment.value === undefined &&
    commentPost.value?.group?.privacy === 'public' &&
    commentPost.value.group.isActive === true &&
    commentPost.value.group.isMember && commentPost.value.group.canComment === true &&
    Boolean(commentPost.value.content.trim())
  );

  async function summarizeGroupDiscussion(): Promise<void> {
    const post = commentPost.value;
    const auth = authQueueFor(app);
    if (!post?.group || !canSummarizeDiscussion.value || summaryPending.value ||
        auth.isIdentityChanging) return;
    const current = currentCommentScope();
    const revision = auth.revision;
    const viewed = commentRequest;
    const sort = commentSort.value;
    const seen = new Set(comments.value.filter(comment => comment.postId === post.id).map(comment => comment.id));
    const valid = () => current() && viewed === commentRequest &&
      !auth.isIdentityChanging && auth.revision === revision;
    const path = localePath('/ai/writing');
    summaryPending.value = true;
    try {
      const groupId = post.group.id;
      const postId = post.id;
      const review = await prepareDiscussion(postId, seen,
        async () => (await app.runWithContext(() =>
          listGroupPostComments(groupId, postId, 1, 20, undefined, sort))).comments,
        async () => {
          const updated = await app.runWithContext(() => getGroupPost(groupId, postId));
          return {
            id: updated.id, content: updated.content,
            visibility: updated.group?.id === groupId && updated.group.isActive === true &&
              updated.group.isMember && updated.group.canComment === true
              ? updated.group.privacy : 'private'
          };
        }, valid, groupId);
      if (!review || !valid()) return;
      const cancel = stageDiscussionDraft(app, revision, review, auth);
      try {
        if (await router.push(path) || router.currentRoute.value.path !== path) cancel();
      } catch (error) {
        cancel();
        throw error;
      }
    } catch {
      if (valid()) toast.error(t('groups.posts.summaryUnavailable'));
    } finally {
      summaryPending.value = false;
    }
  }

  async function sendGroupComment(
    content: string,
    parentCommentId?: number
  ): Promise<boolean> {
    const post = commentPost.value;
    const view = commentView.value;
    const text = content.trim();
    if (!post?.group?.canComment || !commentDialogOpen.value ||
        pendingCommentView === view || authQueueFor(app).isIdentityChanging ||
        (parentCommentId !== undefined && (!Number.isSafeInteger(parentCommentId) ||
          !comments.value.some(comment => comment.id === parentCommentId && comment.postId === post.id)))) {
      return false;
    }
    if (!text || new TextEncoder().encode(text).length > 1000) {
      toast.error(t('groups.posts.replyTooLong'));
      return false;
    }
    const current = currentCommentScope();
    pendingCommentView = view;
    try {
      const reply = await createGroupPostComment(
        post.group.id,
        post.id,
        {
          content: text,
          ...(parentCommentId === undefined ? {} : { parent_comment_id: parentCommentId })
        }
      );
      if (!current()) return false;
      if (reply.postId !== post.id || (reply.parentCommentId ?? undefined) !== parentCommentId ||
          !Number.isSafeInteger(reply.id) || reply.id < 1) {
        toast.error(t('groups.posts.replyUnconfirmed'));
        return false;
      }
      if (citedComment.value === undefined) void app.runWithContext(() => loadCommentsForPost(post));
      patchPost(post.id, item => ({
        ...item,
        commentCount: item.commentCount + 1
      }));
      toast.success(t(parentCommentId === undefined ? 'comment.feedback.submitted' : 'comment.feedback.replySubmitted'));
      return true;
    } catch (caught) {
      if (!current()) return false;
      toast.error(t(parentCommentId === undefined ? 'comment.feedback.sendFailed' : 'comment.feedback.replyFailed'), {
        description:
          caught instanceof Error ? caught.message : undefined
      });
      return false;
    } finally {
      if (pendingCommentView === view) pendingCommentView = undefined;
    }
  }

  function replyToGroupComment(parentCommentId: number, content: string): Promise<boolean> {
    return sendGroupComment(content, parentCommentId);
  }

  async function handleLikeComment(
    commentId: string | number,
    action: 'likeComment' | 'unlikeComment'
  ): Promise<void> {
    const post = commentPost.value;
    if (!post?.group) return;
    const id = Number(commentId);
    if (!Number.isSafeInteger(id) || pendingCommentLikes.value.has(id)) return;
    const current = currentCommentScope();
    pendingCommentLikes.value.add(id);
    try {
      const result = await setGroupCommentLikeStatus(
        post.group.id,
        post.id,
        id,
        action === 'likeComment'
      );
      if (!current()) return;
      if (commentSort.value === 'popular' && citedComment.value === undefined) {
        void app.runWithContext(() => loadCommentsForPost(post));
        return;
      }
      comments.value = comments.value.map(comment => comment.id === id ? {
        ...comment,
        viewer: { ...comment.viewer, hasLiked: result.isLiked },
        counts: { ...comment.counts, likes: result.likesCount }
      } : comment);
    } catch (caught) {
      if (!current()) return;
      if (isNotFound(caught)) comments.value = comments.value.filter(comment => comment.id !== id);
      toast.error(t('comment.feedback.likeFailed'), {
        description: caught instanceof Error ? caught.message : undefined
      });
    } finally {
      pendingCommentLikes.value.delete(id);
    }
  }

  async function handleDeleteComment(
    commentId: string | number
  ): Promise<void> {
    const post = commentPost.value;
    if (!post?.group) return;
    const id = Number(commentId);
    if (!Number.isFinite(id)) return;
    const current = currentCommentScope();
    try {
      await deleteGroupPostComment(post.group.id, post.id, id);
      if (!current()) return;
      comments.value = comments.value.filter(
        comment => comment.id !== id
      );
      void app.runWithContext(() => loadCommentsForPost(post));
      patchPost(post.id, item => ({
        ...item,
        commentCount: Math.max(0, item.commentCount - 1)
      }));
      toast.success(t('comment.feedback.deleted'));
    } catch (caught) {
      if (!current()) return;
      toast.error(t('comment.feedback.deleteFailed'), {
        description:
          caught instanceof Error ? caught.message : undefined
      });
    }
  }

  watch(commentDialogOpen, open => {
    if (!open) {
      commentView.value++;
      commentRequest++;
    }
  }, { flush: 'sync' });

  function clearComments() {
    commentRequest++;
    commentDialogOpen.value = false;
    commentPost.value = null;
    citedComment.value = undefined;
    comments.value = [];
    commentsLoading.value = false;
    commentsFailed.value = false;
    commentsHasNext.value = false;
    commentsPage.value = 0;
  }

  function invalidateDiscussion(): void {
    commentRequest++;
    commentView.value++;
  }

  return {
    commentDialogOpen, commentPost, citedComment, commentView, pendingCommentLikes, comments,
    commentsLoading, commentsFailed, summaryPending, commentOrder, commentSort, commentsHasNext,
    loadCommentsForPost, handleComment, openCommentPost, changeCommentSort, showAllComments,
    canSummarizeDiscussion, summarizeGroupDiscussion, sendGroupComment, replyToGroupComment,
    handleLikeComment, handleDeleteComment, clearComments, invalidateDiscussion
  };
}
