import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import type { PostAnalyticsVM, PostVM } from '@/types/posts';
import type { V2PostSort, V2PostVisibility } from '@/types/v2';
import {
  UnconfirmedPostUpdateError, v2DeletePost, v2GetPost, v2GetPostAnalytics, v2ListMyPosts,
  v2UpdatePost
} from '@/services/posts';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import {
  postEditMediaIds, postEditOwned, postEditPatch, postEditTarget, type PostEditForm
} from '@/utils/post-edit';
import { validMarkdownBody } from '@/utils/post-markdown';

export type AccountPostManager = ReturnType<typeof useAccountPostManager>;

export function useAccountPostManager() {
  const { t, locale } = useAppLocale();
  const localePath = useLocalePath();
  const route = useRoute();
  const app = useNuxtApp();
  const auth = authQueueFor(app);
  const account = usePreferenceStore();
  const targetId = computed(() => postEditTarget(route.query.edit));
  let mounted = false;
  let stopAuth: (() => void) | undefined;
  let linkRequest: AbortController | undefined;
  let saveRequest: AbortController | undefined;
  let listRequest = 0;
  const currentSession = (revision: number) => mounted && revision === auth.revision && !auth.isIdentityChanging;

  type VisibilityFilter = V2PostVisibility | 'all';

  const posts = ref<PostVM[]>([]);
  const selectedPost = ref<PostVM | null>(null);
  const selectedAnalytics = ref<PostAnalyticsVM | null>(null);
  const analyticsCache = ref<Record<number, PostAnalyticsVM>>({});
  const loading = ref(false);
  const analyticsLoading = ref(false);
  const saving = ref(false);
  const deleting = ref(false);
  const page = ref(1);
  const total = ref(0);
  const hasNext = ref(false);
  const pageSize = 12;

  const search = ref('');
  const submittedSearch = ref('');
  const sort = ref<V2PostSort>('newest');
  const visibilityFilter = ref<VisibilityFilter>('all');
  const deleteDialogOpen = ref(false);
  const postToDelete = ref<PostVM | null>(null);

  const emptyForm = (): PostEditForm => ({
    content: '',
    visibility: 'public',
    language: 'zh',
    location: '',
    tags: ''
  });
  const editForm = ref(emptyForm());
  const removedMediaIds = ref(new Set<number>());
  const removePrivateAttachments = ref(false);
  const privateAttachments = computed(() =>
    selectedPost.value?.media.filter(media =>
      media.privateFileName !== undefined && !removedMediaIds.value.has(media.id)) ?? []);
  const isPublishingPrivateMedia = computed(() => editForm.value.visibility === 'public' &&
    privateAttachments.value.length > 0);

  function editPatchFor(post: PostVM) {
    const patch = postEditPatch(editFormFor(post), editForm.value);
    const mediaIds = postEditMediaIds(
      post.media, removedMediaIds.value, isPublishingPrivateMedia.value && removePrivateAttachments.value);
    if (mediaIds !== undefined) patch.mediaIds = mediaIds;
    return patch;
  }

  function updateAttachmentSelection(id: number, event: Event) {
    if (saving.value || !(event.target instanceof HTMLInputElement)) return;
    if (event.target.checked) removedMediaIds.value.delete(id);
    else removedMediaIds.value.add(id);
    removePrivateAttachments.value = false;
  }

  const canSaveEdit = computed(() => {
    const selected = selectedPost.value;
    return !!selected && (!isPublishingPrivateMedia.value || removePrivateAttachments.value) &&
      (!editForm.value.markdown || validMarkdownBody(editForm.value.content)) &&
      Object.keys(editPatchFor(selected)).length > 0;
  });

  const visibilityOptions: Array<{
    value: V2PostVisibility;
    labelKey: string;
  }> = [
    {
      value: 'public',
      labelKey: 'post.composer.visibility.public'
    },
    {
      value: 'followers',
      labelKey: 'post.composer.visibility.followers'
    },
    {
      value: 'mentioned',
      labelKey: 'post.composer.visibility.mentioned'
    },
    {
      value: 'private',
      labelKey: 'post.composer.visibility.private'
    }
  ];

  const filteredPosts = computed(() => {
    if (visibilityFilter.value === 'all') return posts.value;
    return posts.value.filter(
      post => post.visibility === visibilityFilter.value
    );
  });

  const pageSummary = computed(() => {
    const visible = filteredPosts.value;
    return {
      totalPosts: total.value,
      visiblePosts: visible.length,
      views: visible.reduce(
        (sum, post) => sum + post.counts.views,
        0
      ),
      interactions: visible.reduce(
        (sum, post) =>
          sum +
          post.counts.likes +
          post.counts.comments +
          post.counts.replies +
          post.counts.retweets,
        0
      )
    };
  });

  function normalizeVisibility(value: string): V2PostVisibility {
    return visibilityOptions.some(option => option.value === value)
      ? (value as V2PostVisibility)
      : 'public';
  }

  function editFormFor(post: PostVM): PostEditForm {
    return {
      content: post.markdown ?? post.content,
      markdown: post.markdown !== undefined,
      visibility: normalizeVisibility(post.visibility),
      language: post.language || 'zh',
      location: post.location || '',
      tags: post.tags.join(', ')
    };
  }

  async function loadAnalytics(postId: number): Promise<void> {
    const revision = auth.revision;
    if (analyticsCache.value[postId]) {
      selectedAnalytics.value = analyticsCache.value[postId];
      return;
    }
    analyticsLoading.value = true;
    try {
      const analytics = await app.runWithContext(() => v2GetPostAnalytics(postId));
      if (!currentSession(revision)) return;
      analyticsCache.value = {
        ...analyticsCache.value,
        [postId]: analytics
      };
      if (selectedPost.value?.id === postId) {
        selectedAnalytics.value = analytics;
      }
    } catch (error) {
      if (!currentSession(revision)) return;
      toast.error(t('account.posts.feedback.analyticsFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      if (currentSession(revision) && selectedPost.value?.id === postId) analyticsLoading.value = false;
    }
  }

  function selectPost(post: PostVM): void {
    linkRequest?.abort();
    selectedPost.value = post;
    selectedAnalytics.value = null;
    editForm.value = editFormFor(post);
    removedMediaIds.value.clear();
    removePrivateAttachments.value = false;
    analyticsLoading.value = false;
    void loadAnalytics(post.id);
  }

  async function loadLinkedPost() {
    linkRequest?.abort();
    const postId = targetId.value;
    if (!postId || !account.isLoggedIn || auth.isIdentityChanging) return;
    const request = new AbortController();
    linkRequest = request;
    selectedPost.value = null;
    selectedAnalytics.value = null;
    editForm.value = emptyForm();
    removedMediaIds.value.clear();
    removePrivateAttachments.value = false;
    const revision = auth.revision;
    const ownerId = account.preferences.user.id;
    try {
      const post = await app.runWithContext(() => v2GetPost(postId, request.signal));
      if (!currentSession(revision) || request.signal.aborted) return;
      if (!postEditOwned(post, postId, ownerId)) throw Error('POST_EDIT_UNAVAILABLE');
      app.runWithContext(() => selectPost(post));
      await nextTick();
      app.runWithContext(() => {
        if (currentSession(revision) && selectedPost.value?.id === postId) {
          document.getElementById('managed-post-content')?.focus();
        }
      });
    } catch {
      if (currentSession(revision) && !request.signal.aborted) toast.error(t('account.posts.feedback.loadFailed'));
    }
  }

  async function loadPosts(reset = true): Promise<void> {
    const revision = auth.revision;
    const request = ++listRequest;
    const current = () => currentSession(revision) && request === listRequest;
    loading.value = true;
    if (reset) {
      posts.value = [];
      page.value = 1;
      total.value = 0;
      hasNext.value = false;
    }
    try {
      const nextPage = reset ? 1 : page.value + 1;
      const result = await v2ListMyPosts({
        page: nextPage,
        pageSize,
        sort: sort.value,
        q: submittedSearch.value || undefined
      });
      if (!current()) return;
      posts.value = reset
        ? result.items
        : [...posts.value, ...result.items];
      page.value = result.page;
      total.value = result.total;
      hasNext.value = result.hasNext;

      const selectedStillExists =
        selectedPost.value &&
        posts.value.some(post => post.id === selectedPost.value?.id);
      if (!targetId.value && !selectedStillExists && filteredPosts.value[0]) {
        selectPost(filteredPosts.value[0]);
      }
    } catch (error) {
      if (!current()) return;
      toast.error(t('account.posts.feedback.loadFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      if (current()) loading.value = false;
    }
  }

  function submitSearch(): void {
    submittedSearch.value = search.value.trim();
    void loadPosts();
  }

  async function saveSelectedPost(): Promise<void> {
    const post = selectedPost.value;
    if (!post || saving.value || !canSaveEdit.value || auth.isIdentityChanging ||
        !postEditOwned(post, post.id, account.preferences.user.id)) return;
    const patch = editPatchFor(post);
    if (!Object.keys(patch).length) return;
    const revision = auth.revision;
    const request = new AbortController();
    saveRequest = request;
    saving.value = true;
    try {
      const updated = await v2UpdatePost(post.id, patch, request.signal);
      if (!currentSession(revision)) return;
      if (!postEditOwned(updated, post.id, post.author.id)) throw new UnconfirmedPostUpdateError();
      posts.value = posts.value.map(post =>
        post.id === updated.id ? updated : post
      );
      if (selectedPost.value === post) app.runWithContext(() => selectPost(updated));
      toast.success(t('account.posts.feedback.saved'));
      void loadPosts();
    } catch (error) {
      if (!currentSession(revision)) return;
      if (error instanceof UnconfirmedPostUpdateError) {
        toast.error(t('account.posts.feedback.saveUnconfirmed'));
        return;
      }
      toast.error(t('account.posts.feedback.saveFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      if (saveRequest === request) {
        saveRequest = undefined;
        saving.value = false;
      }
    }
  }

  function askDelete(post: PostVM): void {
    postToDelete.value = post;
    deleteDialogOpen.value = true;
  }

  async function confirmDelete(): Promise<void> {
    if (!postToDelete.value || deleting.value || auth.isIdentityChanging) return;
    const revision = auth.revision;
    deleting.value = true;
    try {
      const postId = postToDelete.value.id;
      await v2DeletePost(postId);
      if (!currentSession(revision)) return;
      posts.value = posts.value.filter(post => post.id !== postId);
      total.value = Math.max(0, total.value - 1);
      if (selectedPost.value?.id === postId) {
        selectedPost.value = null;
        selectedAnalytics.value = null;
        if (filteredPosts.value[0]) selectPost(filteredPosts.value[0]);
      }
      toast.success(t('post.feedback.deleted'));
      deleteDialogOpen.value = false;
      postToDelete.value = null;
      void loadPosts();
    } catch (error) {
      if (!currentSession(revision)) return;
      toast.error(t('post.feedback.deleteFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      if (currentSession(revision)) deleting.value = false;
    }
  }

  function openSelectedPost(post: PostVM): void {
    void navigateTo(localePath(`/tweet/${post.id}`));
  }

  function createPost(): void {
    void navigateTo(localePath('/meow'));
  }

  watch(visibilityFilter, () => {
    const selectedVisible =
      selectedPost.value &&
      filteredPosts.value.some(
        post => post.id === selectedPost.value?.id
      );
    if (!selectedVisible && filteredPosts.value[0]) {
      selectPost(filteredPosts.value[0]);
    }
  });

  watch(targetId, () => { if (mounted) void loadLinkedPost(); });
  watch(() => editForm.value.visibility, () => { removePrivateAttachments.value = false; });
  onMounted(() => {
    mounted = true;
    stopAuth = auth.subscribe(() => {
      linkRequest?.abort();
      saveRequest?.abort();
      saveRequest = undefined;
      search.value = '';
      submittedSearch.value = '';
      posts.value = [];
      selectedPost.value = null;
      selectedAnalytics.value = null;
      analyticsCache.value = {};
      editForm.value = emptyForm();
      removedMediaIds.value.clear();
      removePrivateAttachments.value = false;
      postToDelete.value = null;
      deleteDialogOpen.value = false;
      loading.value = analyticsLoading.value = saving.value = deleting.value = false;
      total.value = 0;
      hasNext.value = false;
    });
    void loadPosts(true);
    void loadLinkedPost();
  });
  onBeforeUnmount(() => {
    mounted = false;
    stopAuth?.();
    linkRequest?.abort();
    saveRequest?.abort();
  });

  return {
    t, locale, posts, selectedPost, selectedAnalytics, loading, analyticsLoading, saving,
    deleting, page, total, hasNext, pageSize, search, sort, visibilityFilter, deleteDialogOpen,
    editForm, removedMediaIds, removePrivateAttachments, isPublishingPrivateMedia,
    updateAttachmentSelection, canSaveEdit, visibilityOptions, filteredPosts, pageSummary,
    selectPost, loadPosts, submitSearch, saveSelectedPost, askDelete, confirmDelete,
    openSelectedPost, createPost
  };
}
