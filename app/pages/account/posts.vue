<!--
  我的帖子管理与编辑工作台（/account/posts）。
  采用左列表右详情的双栏布局：支持搜索、排序、客户端可见性筛选、分页加载、单帖互动分析懒加载与缓存、
  URL 深链定位编辑（?edit=<id>）、增量补丁保存（含 Markdown 字节上限校验及私有附件转公开移除确认）与删除确认。
  所有异步请求均结合 auth.revision、请求序号与 AbortController 防护，确保切号/卸载时无过期状态写回。
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  BarChart3,
  Eye,
  FileText,
  Heart,
  Inbox,
  Loader2,
  MessageCircle,
  Pencil,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Sparkles,
  Trash2
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import PrivateMediaDownload from '@/components/PrivateMediaDownload.vue';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table';
import type {
  PostAnalyticsVM,
  PostVM
} from '@/types/posts';
import type {
  V2PostSort,
  V2PostVisibility
} from '@/types/v2';
import {
  UnconfirmedPostUpdateError,
  v2DeletePost,
  v2GetPost,
  v2GetPostAnalytics,
  v2ListMyPosts,
  v2UpdatePost
} from '@/services/posts';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import { postEditMediaIds, postEditOwned, postEditPatch, postEditTarget, type PostEditForm } from '@/utils/post-edit';
import { markdownBytes, maxMarkdownBytes, validMarkdownBody } from '@/utils/post-markdown';

const { t, locale } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const app = useNuxtApp();
const auth = authQueueFor(app);
const account = usePreferenceStore();
// 从路由查询参数 ?edit=<id> 解析需要直达编辑的帖子 ID
const targetId = computed(() => postEditTarget(route.query.edit));
let mounted = false;
let stopAuth: (() => void) | undefined;
// 深链拉取与保存操作的独立中止控制器，以及列表请求的递增序号
let linkRequest: AbortController | undefined;
let saveRequest: AbortController | undefined;
let listRequest = 0;
// 校验组件已挂载且鉴权身份版本与发起请求时保持一致
const currentSession = (revision: number) => mounted && revision === auth.revision && !auth.isIdentityChanging;

type VisibilityFilter = V2PostVisibility | 'all';

const PILL_BASE =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium';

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

// 构造空编辑表单默认对象，供初始化或切号清场时复用
const emptyForm = (): PostEditForm => ({
  content: '',
  visibility: 'public',
  language: 'zh',
  location: '',
  tags: ''
});
const editForm = ref(emptyForm());
// 记录用户在编辑面板中取消勾选（计划移除）的附件 ID 集合
const removedMediaIds = ref(new Set<number>());
// 将含私有附件的帖子转为公开时，需用户显式勾选确认一并移除私有附件
const removePrivateAttachments = ref(false);
// 当前选中帖子中尚未被手动移除的私有附件列表
const privateAttachments = computed(() =>
  selectedPost.value?.media.filter(media =>
    media.privateFileName !== undefined && !removedMediaIds.value.has(media.id)) ?? []);
// 是否正在尝试将仍携带私有附件的帖子变更为 public 可见性
const isPublishingPrivateMedia = computed(() => editForm.value.visibility === 'public' &&
  privateAttachments.value.length > 0);

/** 计算相对于原帖的增量更新载荷，按需附带裁剪后的 mediaIds（公开时自动剔除私有附件） */
function editPatchFor(post: PostVM) {
  const patch = postEditPatch(editFormFor(post), editForm.value);
  const mediaIds = postEditMediaIds(
    post.media, removedMediaIds.value, isPublishingPrivateMedia.value && removePrivateAttachments.value);
  if (mediaIds !== undefined) patch.mediaIds = mediaIds;
  return patch;
}

/** 响应附件保留复选框变更，同步维护移除集合并重置私有附件清理确认开关 */
function updateAttachmentSelection(id: number, event: Event) {
  if (saving.value || !(event.target instanceof HTMLInputElement)) return;
  if (event.target.checked) removedMediaIds.value.delete(id);
  else removedMediaIds.value.add(id);
  removePrivateAttachments.value = false;
}

// 判定当前编辑内容是否满足保存条件：私有附件转公开已确认、Markdown 未超限且存在实际修改字段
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

const languageOptions = [
  { value: 'zh', labelKey: 'account.posts.language.zh' },
  { value: 'en', labelKey: 'account.posts.language.en' },
  { value: 'ja', labelKey: 'account.posts.language.ja' },
  { value: 'ko', labelKey: 'account.posts.language.ko' }
];

// 在已拉取帖子集合上执行客户端可见性筛选
const filteredPosts = computed(() => {
  if (visibilityFilter.value === 'all') return posts.value;
  return posts.value.filter(
    post => post.visibility === visibilityFilter.value
  );
});

// 优先读取已加载的详尽单帖分析数据，未返回前使用帖子基础统计作为即时占位值
const selectedStats = computed(() => {
  const post = selectedPost.value;
  const analytics = selectedAnalytics.value;
  if (!post) return null;
  return {
    views: analytics?.views ?? post.counts.views,
    likes: analytics?.likes ?? post.counts.likes,
    comments: analytics?.comments ?? post.counts.comments,
    replies: analytics?.replies ?? post.counts.replies,
    retweets: analytics?.retweets ?? post.counts.retweets,
    engagementScore:
      analytics?.engagementScore ?? post.counts.engagementScore,
    likeRate: analytics?.likeRate ?? 0
  };
});

// 计算顶部汇总卡片数据：总帖数取服务端总数，其余指标基于当前筛选可见帖子累加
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

/** 按帖子可见性返回对应的胶囊徽章颜色类名 */
function visibilityPillClass(value: string): string {
  switch (value) {
    case 'public':
      return `${PILL_BASE} border-sky-200/60 bg-sky-100/60 text-sky-700 dark:border-sky-900/40 dark:bg-sky-950/40 dark:text-sky-300`;
    case 'followers':
      return `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`;
    case 'mentioned':
      return `${PILL_BASE} border-violet-200/60 bg-violet-100/60 text-violet-700 dark:border-violet-900/40 dark:bg-violet-950/40 dark:text-violet-300`;
    case 'private':
      return `${PILL_BASE} border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300`;
    default:
      return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
  }
}

/** 将服务端返回的可见性字符串校验归一化，未知值回退为 public */
function normalizeVisibility(value: string): V2PostVisibility {
  return visibilityOptions.some(option => option.value === value)
    ? (value as V2PostVisibility)
    : 'public';
}

/** 获取可见性枚举对应的本地化标签文案 */
function visibilityLabel(value: string): string {
  const option = visibilityOptions.find(
    item => item.value === value
  );
  return option ? t(option.labelKey) : value;
}

/** 按当前界面语言格式化帖子创建时间 */
function formatDate(value: string): string {
  if (!value) return '-';
  return new Date(value).toLocaleString(locale.value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

/** 由帖子视图模型派生右侧编辑表单初始值（若为 Markdown 帖则回填原始 markdown 文本） */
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

/** 懒加载并按 postId 缓存单帖互动分析；响应返回后校验会话版本及当前选中帖未切换 */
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

/** 切换右侧正在编辑/查看的帖子，重置表单与附件状态并异步拉取分析指标 */
function selectPost(post: PostVM): void {
  // 手动选中列表项时中止可能仍在进行的深链拉取，防止后续回调覆盖当前选择
  linkRequest?.abort();
  selectedPost.value = post;
  selectedAnalytics.value = null;
  editForm.value = editFormFor(post);
  removedMediaIds.value.clear();
  removePrivateAttachments.value = false;
  analyticsLoading.value = false;
  void loadAnalytics(post.id);
}

/** 处理 ?edit=<id> 深链：拉取目标帖并校验当前账号所有权，通过后选中并自动聚焦正文输入框 */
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
    // 防越权编辑：校验返回帖子 ID 与作者 ID 均归属当前登录用户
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

/** 分页查询我的帖子列表（reset=true 重置至第 1 页，false 追加下一页），并在非深链场景下默认选中首条可见帖 */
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
    // 若未指定深链编辑目标且原选中帖已不在列表中，自动选中当前第一条可见帖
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

/** 固化去首尾空白的搜索关键词并从第 1 页重新拉取帖子列表 */
function submitSearch(): void {
  submittedSearch.value = search.value.trim();
  void loadPosts();
}

/**
 * 提交选中帖子的增量修改：
 * 先核对所有权与补丁非空，再校验服务端返回对象身份一致（否则抛出 UnconfirmedPostUpdateError 告警），
 * 成功后就地更新本地项并重新同步列表以对齐排序与筛选结果。
 */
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
    // 防异常响应污染：校验更新返回仍指向同一帖子及同一作者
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

/** 打开删除二次确认弹窗并记录待删除帖子 */
function askDelete(post: PostVM): void {
  postToDelete.value = post;
  deleteDialogOpen.value = true;
}

/** 执行确认删除：乐观剔除列表、必要时重选首条可见帖，并触发服务端列表刷新 */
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

/** 跳转到所选帖子的公开详情页 */
function openSelectedPost(post: PostVM): void {
  void navigateTo(localePath(`/tweet/${post.id}`));
}

/** 跳转到新建帖子编辑页 */
function createPost(): void {
  void navigateTo(localePath('/meow'));
}

// 可见性筛选改变时，若原选中帖已被隐藏则自动切换到新可见列表的首项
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

// 路由中 ?edit 参数变动时加载对应的深链目标帖
watch(targetId, () => { if (mounted) void loadLinkedPost(); });
// 切换表单目标可见性时重置私有附件移除确认，防止误勾选遗留
watch(() => editForm.value.visibility, () => { removePrivateAttachments.value = false; });
onMounted(() => {
  mounted = true;
  // 订阅鉴权变更：切号或登出立即中止所有在途请求并清空列表、缓存与表单状态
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
</script>

<template>
  <div class="grid gap-4">
    <!-- 顶部页头卡片：标题说明及刷新/新建帖子按钮 -->
    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header
        class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
      >
        <div class="flex items-start gap-3">
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
          >
            <FileText class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h2 class="text-lg font-semibold tracking-tight">
              {{ t('account.posts.title') }}
            </h2>
            <p class="text-xs text-muted-foreground">
              {{ t('account.posts.description') }}
            </p>
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            :disabled="loading"
            @click="loadPosts(true)"
          >
            <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
            <RefreshCw v-else class="h-3.5 w-3.5" />
            {{ t('common.refresh') }}
          </Button>
          <Button class="h-9 rounded-md shadow-xs" @click="createPost">
            <Plus class="h-3.5 w-3.5" />
            {{ t('account.posts.create') }}
          </Button>
        </div>
      </header>
    </section>

    <!-- 汇总数据概览卡片：总帖数、当前筛选可见数、浏览量与互动总量 -->
    <section class="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
          {{ t('account.posts.stats.total') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.totalPosts }}
        </div>
      </article>
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
          {{ t('account.posts.stats.visible') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.visiblePosts }}
        </div>
      </article>
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-muted-foreground">
          <Eye class="h-3 w-3" />
          {{ t('account.posts.stats.views') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.views }}
        </div>
      </article>
      <article
        class="grid gap-1.5 rounded-xl border border-border/60 bg-card p-4 shadow-none"
      >
        <div class="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-muted-foreground">
          <Sparkles class="h-3 w-3" />
          {{ t('account.posts.stats.interactions') }}
        </div>
        <div class="text-2xl font-semibold tabular-nums">
          {{ pageSummary.interactions }}
        </div>
      </article>
    </section>

    <!-- 检索与筛选工具栏：关键词搜索、服务端排序与客户端可见性过滤 -->
    <section
      class="grid gap-3 rounded-xl border border-border/60 bg-card p-4 shadow-none lg:grid-cols-[minmax(0,1fr)_200px_180px_120px]"
    >
      <div class="relative">
        <Search
          class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          v-model="search"
          class="h-9 pl-9 shadow-xs"
          :placeholder="t('account.posts.searchPlaceholder')"
          @keyup.enter="submitSearch"
        />
      </div>
      <Select v-model="sort" @update:model-value="loadPosts(true)">
        <SelectTrigger class="h-9 w-full rounded-md shadow-xs">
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
      <Select v-model="visibilityFilter">
        <SelectTrigger class="h-9 w-full rounded-md shadow-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">
            {{ t('account.posts.visibility.all') }}
          </SelectItem>
          <SelectItem
            v-for="option in visibilityOptions"
            :key="option.value"
            :value="option.value"
          >
            {{ t(option.labelKey) }}
          </SelectItem>
        </SelectContent>
      </Select>
      <Button
        variant="secondary"
        class="h-9 rounded-md shadow-xs"
        @click="submitSearch"
      >
        {{ t('common.search') }}
      </Button>
    </section>

    <!-- 主体双栏工作台：左侧为可分页帖子表格，右侧为选中帖分析与实时编辑面板 -->
    <div
      class="grid min-h-[620px] gap-4 xl:grid-cols-[minmax(0,1fr)_28rem]"
    >
      <!-- 左侧帖子列表面板：展示分页信息、骨架屏/空态、可选择帖子表格与加载更多按钮 -->
      <section
        class="grid min-w-0 overflow-hidden rounded-xl border border-border/60 bg-card shadow-none"
      >
        <header
          class="flex items-center justify-between gap-3 border-b border-border/60 bg-background/60 px-4 py-3 backdrop-blur"
        >
          <h3 class="text-sm font-semibold tracking-tight">
            {{
              t('account.posts.listTitle', {
                count: filteredPosts.length
              })
            }}
          </h3>
          <span
            :class="[
              PILL_BASE,
              'border-border/60 bg-muted/40 text-muted-foreground'
            ]"
          >
            {{ t('common.pagination', {
              page,
              totalPages: Math.max(1, Math.ceil(total / pageSize)),
              total
            }) }}
          </span>
        </header>

        <div class="p-3">
          <div
            v-if="loading && posts.length === 0"
            class="grid gap-3"
          >
            <Skeleton
              v-for="index in 4"
              :key="index"
              class="h-36 rounded-lg"
            />
          </div>

          <div
            v-else-if="filteredPosts.length === 0"
            class="flex min-h-[360px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/60 bg-muted/10 px-6 py-12 text-center"
          >
            <span
              class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
            >
              <Inbox class="h-5 w-5 text-muted-foreground" />
            </span>
            <div class="text-sm font-medium">
              {{ t('account.posts.emptyTitle') }}
            </div>
            <p class="max-w-sm text-xs text-muted-foreground">
              {{ t('account.posts.emptyDescription') }}
            </p>
            <Button
              class="mt-2 h-9 rounded-md shadow-xs"
              @click="createPost"
            >
              <Plus class="h-3.5 w-3.5" />
              {{ t('account.posts.create') }}
            </Button>
          </div>

          <ScrollArea v-else class="h-[min(640px,calc(100dvh-16rem))] rounded-md">
            <div class="pr-3">
              <Table class="min-w-[760px]">
                <TableHeader>
                  <TableRow class="border-border/60 bg-muted/20 hover:bg-muted/30">
                    <TableHead class="h-9 w-[42%] text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.table.post') }}
                    </TableHead>
                    <TableHead class="h-9 text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.form.visibility') }}
                    </TableHead>
                    <TableHead class="h-9 text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.table.createdAt') }}
                    </TableHead>
                    <TableHead class="h-9 text-right text-[11px] uppercase tracking-wider text-muted-foreground">
                      {{ t('account.posts.table.metrics') }}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow
                    v-for="post in filteredPosts"
                    :key="post.id"
                    role="button"
                    tabindex="0"
                    class="cursor-pointer border-border/60 align-top transition-colors hover:bg-muted/30"
                    :class="
                      selectedPost?.id === post.id
                        ? 'bg-primary/5'
                        : ''
                    "
                    :data-state="
                      selectedPost?.id === post.id
                        ? 'selected'
                        : undefined
                    "
                    @click="selectPost(post)"
                    @keyup.enter="selectPost(post)"
                    @keyup.space="selectPost(post)"
                  >
                    <TableCell>
                      <div class="flex items-start gap-3">
                        <div
                          v-if="post.media[0]?.thumbnailUrl"
                          class="hidden h-16 w-20 shrink-0 overflow-hidden rounded-md border border-border/60 bg-muted sm:block"
                        >
                          <img
                            :src="post.media[0]?.thumbnailUrl || ''"
                            :alt="t('post.media.thumbnailAlt')"
                            class="h-full w-full object-cover"
                          />
                        </div>
                        <div class="min-w-0">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span
                              :class="[
                                PILL_BASE,
                                'border-border/60 bg-muted/40 text-muted-foreground'
                              ]"
                            >
                              {{ post.postType }}
                            </span>
                            <span class="font-mono text-[11px] text-muted-foreground">
                              #{{ post.id }}
                            </span>
                          </div>
                          <p class="mt-2 line-clamp-2 text-sm leading-relaxed">
                            {{
                              post.content ||
                              t('account.posts.emptyContent')
                            }}
                          </p>
                          <div
                            v-if="post.tags.length > 0"
                            class="mt-2 flex flex-wrap gap-1"
                          >
                            <span
                              v-for="tag in post.tags"
                              :key="tag"
                              :class="[
                                PILL_BASE,
                                'border-primary/20 bg-primary/5 text-primary'
                              ]"
                            >
                              #{{ tag }}
                            </span>
                          </div>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span :class="visibilityPillClass(post.visibility)">
                        {{ visibilityLabel(post.visibility) }}
                      </span>
                    </TableCell>
                    <TableCell class="font-mono text-xs tabular-nums text-muted-foreground">
                      {{ formatDate(post.createdAt) }}
                    </TableCell>
                    <TableCell>
                      <div
                        class="grid min-w-44 grid-cols-2 gap-2 text-xs text-muted-foreground"
                      >
                        <span class="flex items-center gap-1 tabular-nums">
                          <Eye class="h-3.5 w-3.5" />
                          {{ post.counts.views }}
                        </span>
                        <span class="flex items-center gap-1 tabular-nums">
                          <Heart class="h-3.5 w-3.5" />
                          {{ post.counts.likes }}
                        </span>
                        <span class="flex items-center gap-1 tabular-nums">
                          <MessageCircle class="h-3.5 w-3.5" />
                          {{
                            post.counts.comments + post.counts.replies
                          }}
                        </span>
                        <span class="flex items-center gap-1 tabular-nums">
                          <Repeat class="h-3.5 w-3.5" />
                          {{ post.counts.retweets }}
                        </span>
                      </div>
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>

              <div v-if="hasNext" class="flex justify-center pt-4">
                <Button
                  variant="outline"
                  class="h-9 rounded-md shadow-xs"
                  :disabled="loading"
                  @click="loadPosts(false)"
                >
                  <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
                  {{ loading ? t('common.loading') : t('common.loadMore') }}
                </Button>
              </div>
            </div>
          </ScrollArea>
        </div>
      </section>

      <!-- 右侧详情与编辑面板：展示选中帖互动指标、内容/Markdown 表单、附件保留控制及保存/删除操作 -->
      <section
        class="grid min-w-0 overflow-hidden rounded-xl border border-border/60 bg-card shadow-none"
      >
        <header
          class="flex items-start gap-3 border-b border-border/60 bg-background/60 px-5 py-4 backdrop-blur"
        >
          <span
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
          >
            <Pencil class="h-4 w-4" />
          </span>
          <div class="min-w-0 grid gap-0.5">
            <h3 class="text-base font-semibold tracking-tight">
              {{ t('account.posts.detailTitle') }}
            </h3>
            <p class="text-xs text-muted-foreground">
              {{ t('account.posts.detailDescription') }}
            </p>
          </div>
        </header>

        <div class="p-5">
          <div
            v-if="!selectedPost"
            class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/60 bg-muted/10 py-16 text-center"
          >
            <span
              class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
            >
              <BarChart3 class="h-5 w-5 text-muted-foreground" />
            </span>
            <p class="text-sm text-muted-foreground">
              {{ t('account.posts.noSelection') }}
            </p>
          </div>

          <div v-else class="grid gap-5">
            <div class="grid grid-cols-2 gap-3">
              <div
                v-for="metric in [
                  {
                    label: t('account.posts.metrics.views'),
                    value: selectedStats?.views ?? 0
                  },
                  {
                    label: t('account.posts.metrics.likes'),
                    value: selectedStats?.likes ?? 0
                  },
                  {
                    label: t('account.posts.metrics.comments'),
                    value: selectedStats?.comments ?? 0
                  },
                  {
                    label: t('account.posts.metrics.replies'),
                    value: selectedStats?.replies ?? 0
                  },
                  {
                    label: t('account.posts.metrics.retweets'),
                    value: selectedStats?.retweets ?? 0
                  },
                  {
                    label: t('account.posts.metrics.engagement'),
                    value: selectedStats?.engagementScore ?? 0
                  }
                ]"
                :key="metric.label"
                class="grid gap-0.5 rounded-lg border border-border/60 bg-muted/20 p-3"
              >
                <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
                  {{ metric.label }}
                </div>
                <div class="text-lg font-semibold tabular-nums">
                  {{ metric.value }}
                </div>
              </div>
            </div>

            <div class="grid gap-0.5 rounded-lg border border-border/60 bg-muted/20 p-3">
              <div class="text-[11px] uppercase tracking-wider text-muted-foreground">
                {{ t('account.posts.metrics.likeRate') }}
              </div>
              <div class="text-lg font-semibold tabular-nums">
                {{
                  `${Math.round((selectedStats?.likeRate ?? 0) * 100)}%`
                }}
              </div>
              <div
                v-if="analyticsLoading"
                class="flex items-center gap-1.5 text-[11px] text-muted-foreground"
              >
                <Loader2 class="h-3 w-3 animate-spin" />
                {{ t('account.posts.loadingAnalytics') }}
              </div>
            </div>

            <div class="h-px w-full bg-border/60" />

            <div class="grid gap-2">
              <Label for="managed-post-content" class="text-xs font-medium">
                {{ t('account.posts.form.content') }}
              </Label>
              <Textarea
                id="managed-post-content"
                v-model="editForm.content"
                :disabled="saving"
                rows="7"
                class="resize-none shadow-xs"
              />
              <div v-if="selectedPost.postType === 'post'" class="flex flex-wrap items-center gap-3">
                <label class="flex items-center gap-2 text-sm">
                  <input v-model="editForm.markdown" type="checkbox" :disabled="saving" />{{ t('post.markdown.mode') }}
                </label>
                <span v-if="editForm.markdown" class="text-xs"
                  :class="markdownBytes(editForm.content) > maxMarkdownBytes ? 'text-destructive' : 'text-muted-foreground'">
                  {{ t('post.markdown.size',{used:markdownBytes(editForm.content),limit:maxMarkdownBytes}) }}
                </span>
              </div>
            </div>

            <div class="grid gap-3 sm:grid-cols-2">
              <div class="grid gap-2">
                <Label class="text-xs font-medium">
                  {{ t('account.posts.form.visibility') }}
                </Label>
                <Select v-model="editForm.visibility" :disabled="saving">
                  <SelectTrigger class="h-9 rounded-md shadow-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem
                      v-for="option in visibilityOptions"
                      :key="option.value"
                      :value="option.value"
                    >
                      {{ t(option.labelKey) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div class="grid gap-2">
                <Label class="text-xs font-medium">
                  {{ t('account.posts.form.language') }}
                </Label>
                <Select v-model="editForm.language" :disabled="saving">
                  <SelectTrigger class="h-9 rounded-md shadow-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem
                      v-for="option in languageOptions"
                      :key="option.value"
                      :value="option.value"
                    >
                      {{ t(option.labelKey) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <fieldset v-if="selectedPost.media.length" class="grid gap-2">
              <legend class="mb-2 text-xs font-medium">{{ t('media.keepAttachments') }}</legend>
              <div v-for="(item, index) in selectedPost.media" :key="item.id" class="flex flex-wrap items-center gap-2">
                <label class="flex min-w-0 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    :checked="!removedMediaIds.has(item.id)"
                    :disabled="saving"
                    @change="updateAttachmentSelection(item.id, $event)"
                  />
                  <span class="break-all">{{ item.fileName || item.altText || t('media.attachmentNumber', { number: index + 1 }) }}</span>
                </label>
                <PrivateMediaDownload
                  v-if="item.privateFileName !== undefined && !removedMediaIds.has(item.id)"
                  :media-id="item.id"
                  :file-name="item.privateFileName"
                />
              </div>
            </fieldset>
            <label v-if="isPublishingPrivateMedia" class="flex items-center gap-2 text-sm">
              <input v-model="removePrivateAttachments" type="checkbox" :disabled="saving" />
              {{ t('media.removePrivateToPublish') }}
            </label>

            <div class="grid gap-2">
              <Label for="managed-post-location" class="text-xs font-medium">
                {{ t('account.posts.form.location') }}
              </Label>
              <Input
                id="managed-post-location"
                v-model="editForm.location"
                :disabled="saving"
                class="h-9 shadow-xs"
                :placeholder="t('post.composer.locationPlaceholder')"
              />
            </div>

            <div class="grid gap-2">
              <Label for="managed-post-tags" class="text-xs font-medium">
                {{ t('account.posts.form.tags') }}
              </Label>
              <Input
                id="managed-post-tags"
                v-model="editForm.tags"
                :disabled="saving"
                class="h-9 shadow-xs"
                :placeholder="t('account.posts.form.tagsPlaceholder')"
              />
            </div>

            <div class="flex flex-wrap justify-between gap-2 border-t border-border/60 pt-4">
              <Button
                variant="outline"
                class="h-9 rounded-md shadow-xs"
                @click="openSelectedPost(selectedPost)"
              >
                <Eye class="h-3.5 w-3.5" />
                {{ t('account.posts.open') }}
              </Button>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="destructive"
                  class="h-9 rounded-md shadow-xs"
                  @click="askDelete(selectedPost)"
                >
                  <Trash2 class="h-3.5 w-3.5" />
                  {{ t('common.delete') }}
                </Button>
                <Button
                  class="h-9 rounded-md shadow-xs"
                  :disabled="saving || !canSaveEdit"
                  @click="saveSelectedPost"
                >
                  <Loader2 v-if="saving" class="h-3.5 w-3.5 animate-spin" />
                  <Pencil v-else class="h-3.5 w-3.5" />
                  {{
                    saving
                      ? t('common.processing')
                      : t('account.posts.save')
                  }}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- 删除帖子二次确认对话框 -->
    <Dialog
      :open="deleteDialogOpen"
      @update:open="deleteDialogOpen = $event"
    >
      <DialogContent
        class="max-w-md overflow-hidden rounded-xl border-border/60 p-0"
      >
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-4 backdrop-blur"
        >
          <DialogTitle
            class="flex items-center gap-2 text-base font-semibold tracking-tight"
          >
            <span
              class="flex h-7 w-7 items-center justify-center rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </span>
            {{ t('post.delete.title') }}
          </DialogTitle>
          <DialogDescription class="text-xs">
            {{ t('post.delete.description') }}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter
          class="flex-col gap-2 border-t border-border/60 bg-muted/20 px-5 py-3 sm:flex-row"
        >
          <Button
            variant="outline"
            class="h-9 w-full rounded-md shadow-xs sm:w-auto"
            @click="deleteDialogOpen = false"
          >
            {{ t('common.cancel') }}
          </Button>
          <Button
            variant="destructive"
            class="h-9 w-full rounded-md shadow-xs sm:w-auto"
            :disabled="deleting"
            @click="confirmDelete"
          >
            <Loader2 v-if="deleting" class="h-3.5 w-3.5 animate-spin" />
            {{
              deleting ? t('common.processing') : t('common.delete')
            }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
