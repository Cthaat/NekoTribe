import { computed, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import {
  deleteGroupPost, listJoinedGroupPostFeed, setGroupPostLikeStatus, setGroupPostPinStatus
} from '@/services/groups';
import { v2CreateReport } from '@/api/v2/moderation';
import type { Group, GroupPost } from '@/types/groups';
import type { V2GroupPostListType, V2ModerationReportReason } from '@/types/v2';
import { usePreferenceStore } from '~/stores/user';
import { authQueueFor } from '@/services/auth-request-queue';

export type GroupPostFeed = ReturnType<typeof useGroupPostFeed>;

export function useGroupPostFeed() {
  const { t } = useAppLocale();
  const localePath = useLocalePath();
  const app = useNuxtApp();
  const preferenceStore = usePreferenceStore();

  const pageSize = 10;
  const selectedGroupId = ref('all');
  const selectedType = ref<V2GroupPostListType>('all');
  const groups = ref<Group[]>([]);
  const posts = ref<GroupPost[]>([]);
  const page = ref(1);
  const total = ref(0);
  const hasNext = ref(false);
  const loading = ref(false);
  const loadingMore = ref(false);
  const error = ref<string | null>(null);
  let postRequest = 0;
  const pendingPostMutations = ref(new Set<number>());
  const reportDialogOpen = ref(false);
  const reportPost = ref<GroupPost | null>(null);
  const reportReason = ref<V2ModerationReportReason>('spam');
  const reportDescription = ref('');
  const isSubmittingReport = ref(false);

  const typeOptions: {
    value: V2GroupPostListType;
    labelKey: string;
  }[] = [
    { value: 'all', labelKey: 'groups.posts.types.all' },
    {
      value: 'pinned',
      labelKey: 'groups.posts.types.pinned'
    },
    {
      value: 'announcement',
      labelKey: 'groups.posts.types.announcement'
    }
  ];

  const reportReasons: V2ModerationReportReason[] = [
    'spam',
    'harassment',
    'hate',
    'violence',
    'adult',
    'misinformation',
    'copyright',
    'other'
  ];

  const currentUserId = computed(() =>
    Number(preferenceStore.preferences.user.id)
  );

  const selectedGroupNumericId = computed(() => {
    if (selectedGroupId.value === 'all') return undefined;
    const id = Number(selectedGroupId.value);
    return Number.isFinite(id) ? id : undefined;
  });

  const selectedGroup = computed(() => {
    const id = selectedGroupNumericId.value;
    if (!id) return null;
    return groups.value.find(group => group.id === id) ?? null;
  });

  function patchPost(
    postId: number,
    updater: (post: GroupPost) => GroupPost
  ): void {
    posts.value = posts.value.map(post =>
      post.id === postId ? updater(post) : post
    );
  }

  async function loadPosts(append: boolean): Promise<void> {
    if (authQueueFor(app).isIdentityChanging) return;
    const owner = preferenceStore.authRevision();
    if (append) {
      if (loading.value || loadingMore.value || !hasNext.value) return;
      loadingMore.value = true;
    } else {
      loading.value = true;
    }
    error.value = null;

    const request = append ? postRequest : ++postRequest;
    const valid = () => request === postRequest && preferenceStore.isAuthCurrent(owner);
    const nextPage = append ? page.value + 1 : 1;

    try {
      const result = await listJoinedGroupPostFeed({
        groupId: selectedGroupNumericId.value,
        type: selectedType.value,
        page: nextPage,
        pageSize
      }, valid);
      if (!valid()) return;
      groups.value = result.groups;
      posts.value = append
        ? [...posts.value, ...result.posts]
        : result.posts;
      page.value = nextPage;
      total.value = result.total;
      hasNext.value = result.hasNext;
    } catch (caught) {
      if (!valid()) return;
      const message =
        caught instanceof Error
          ? caught.message
          : t('groups.posts.loadFailed');
      error.value = message;
      if (!append) {
        posts.value = [];
        total.value = 0;
        hasNext.value = false;
      }
      toast.error(t('groups.posts.loadFailed'), {
        description: message
      });
    } finally {
      if (valid()) {
        loading.value = false;
        loadingMore.value = false;
      }
    }
  }

  async function refreshPosts(): Promise<void> {
    await loadPosts(false);
  }

  async function handleLoadMore(): Promise<void> {
    await loadPosts(true);
  }

  async function handleRefresh(): Promise<void> {
    await refreshPosts();
    if (!error.value) {
      toast.success(t('groups.posts.refreshed'));
    }
  }

  function isNotFound(caught: unknown): boolean {
    return typeof caught === 'object' && caught !== null &&
      'statusCode' in caught && caught.statusCode === 404;
  }

  function removePost(postId: number): void {
    if (!posts.value.some(post => post.id === postId)) return;
    posts.value = posts.value.filter(post => post.id !== postId);
    total.value = Math.max(total.value - 1, 0);
  }

  async function mutatePost(
    postId: number,
    errorKey: string,
    mutate: (groupId: number, post: GroupPost) => Promise<((post: GroupPost) => GroupPost) | null>,
    reload = false
  ): Promise<void> {
    const post = posts.value.find(item => item.id === postId);
    if (!post?.group || pendingPostMutations.value.has(postId)) return;
    const request = postRequest;
    const owner = preferenceStore.authRevision();
    const valid = () => request === postRequest && preferenceStore.isAuthCurrent(owner);
    if (authQueueFor(app).isIdentityChanging) return;
    pendingPostMutations.value.add(postId);
    try {
      const update = await mutate(post.group.id, post);
      if (!valid()) return;
      if (!update) {
        removePost(postId);
        toast.success(t('groups.post.feedback.deleted'));
        await app.runWithContext(refreshPosts);
        return;
      }
      if (reload) {
        await app.runWithContext(refreshPosts);
        return;
      }
      patchPost(postId, update);
      if (selectedType.value === 'pinned' &&
          posts.value.some(item => item.id === postId && !item.isPinned)) {
        removePost(postId);
      }
    } catch (caught) {
      if (!valid()) return;
      if (isNotFound(caught)) removePost(postId);
      toast.error(t(errorKey), {
        description: caught instanceof Error ? caught.message : undefined
      });
    } finally {
      pendingPostMutations.value.delete(postId);
    }
  }

  function handleLike(postId: number): Promise<void> {
    return mutatePost(postId, 'groups.posts.likeFailed', async (groupId, post) => {
      const result = await setGroupPostLikeStatus(groupId, post.id, !post.isLiked);
      return current => ({
        ...current,
        isLiked: result.is_liked,
        likeCount: result.likes_count
      });
    });
  }

  function handlePin(postId: number, isPinned: boolean): Promise<void> {
    return mutatePost(postId, 'groups.posts.pinFailed', async (groupId, post) => {
      const result = await setGroupPostPinStatus(groupId, post.id, isPinned);
      return current => ({ ...current, isPinned: result.is_pinned });
    }, true);
  }

  async function handleDelete(postId: number): Promise<void> {
    await mutatePost(postId, 'groups.posts.deleteFailed', async (groupId, post) => {
      await deleteGroupPost(groupId, post.id);
      return null;
    });
  }

  async function handleShare(postId: number): Promise<void> {
    const post = posts.value.find(item => item.id === postId);
    if (!post?.group || typeof window === 'undefined') return;
    const url = new URL(localePath('/groups/posts'), window.location.origin);
    url.searchParams.set('group', String(post.group.id));
    url.searchParams.set('post', String(post.id));

    try {
      if (!navigator.clipboard) {
        toast.info(url.toString());
        return;
      }
      await navigator.clipboard.writeText(url.toString());
      toast.success(t('groups.posts.shareCopied'));
    } catch {
      toast.info(url.toString());
    }
  }

  function handleReport(postId: number): void {
    const post = posts.value.find(item => item.id === postId);
    if (!post) return;
    reportPost.value = post;
    reportReason.value = 'spam';
    reportDescription.value = '';
    reportDialogOpen.value = true;
  }

  async function submitGroupPostReport(): Promise<void> {
    if (!reportPost.value) return;
    isSubmittingReport.value = true;
    try {
      await v2CreateReport({
        target_type: 'group_post',
        target_id: reportPost.value.id,
        reason: reportReason.value,
        description:
          reportDescription.value.trim() || undefined
      });
      toast.success(t('groups.post.feedback.reported'));
      reportDialogOpen.value = false;
      reportPost.value = null;
    } catch (caught) {
      toast.error(t('post.feedback.reportFailed'), {
        description:
          caught instanceof Error ? caught.message : undefined
      });
    } finally {
      isSubmittingReport.value = false;
    }
  }

  watch([selectedGroupId, selectedType], () => {
    void refreshPosts();
  });

  function invalidatePosts(): void {
    postRequest++;
  }

  function resetFeed(): void {
    invalidatePosts();
    posts.value = [];
    groups.value = [];
    total.value = 0;
    hasNext.value = false;
    loading.value = false;
    loadingMore.value = false;
  }

  return {
    t, localePath, app, preferenceStore, selectedGroupId, selectedType, groups, posts, total,
    hasNext, loading, loadingMore, error, pendingPostMutations, reportDialogOpen,
    reportReason, reportDescription, isSubmittingReport, typeOptions, reportReasons,
    currentUserId, selectedGroup, patchPost, refreshPosts, handleLoadMore, handleRefresh,
    isNotFound, handleLike, handlePin, handleDelete, handleShare, handleReport,
    submitGroupPostReport, invalidatePosts, resetFeed
  };
}
