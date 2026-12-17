<!--
  核心帖子卡片组件：同时承载信息流卡片态（focused=false）与详情页主帖聚焦态（focused=true）。
  整合回复/引用/转发原帖上下文异步加载、纯文本折叠与 Markdown 渲染、链接预览、投票面板、公有媒体九宫格/灯箱与私密附件下载，
  并提供点赞/收藏乐观交互、主页置顶、编辑/删除确认、推荐负反馈（不感兴趣/减少推荐）及内容举报弹窗。
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import {
  v2GetPost,
  type PostVM
} from '@/services';
import { v2CreateReport } from '@/api/v2/moderation';
import { v2SendRecommendationFeedback, type RecommendationAction } from '@/api/v2/posts';
import type { V2ModerationReportReason } from '@/types/v2';
import UserAvatar from '@/components/UserAvatar.vue';
import AnimatedNumber from '@/components/motion/AnimatedNumber.vue';
import LikeButton from '@/components/motion/LikeButton.vue';
import { formatFullTime, formatRelativeTime } from '@/utils/relativeTime';
import AppButton from '@/components/app/AppButton.vue';
import Lightbox from '@/components/Lightbox.vue';
import PrivateMediaDownload from '@/components/PrivateMediaDownload.vue';
import B13MediaPreviewImage from '@/components/b13/B13MediaPreviewImage.vue';
import { selectB13MediaPreviewUrl } from '@/utils/b13-media-multipart';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  MessageCircle,
  Repeat,
  MoreHorizontal,
  Trash2,
  BadgeCheck,
  Bookmark,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  MessageSquareQuote,
  PlayCircle,
  Flag,
  EyeOff,
  ListFilter,
  Loader2,
  BrainCircuit,
  Hash,
  MapPin,
  Pin,
  PinOff,
  Pencil,
  Share
} from 'lucide-vue-next';
import { useTweetStore } from '@/stores/tweetStore'; // 1. 引入 store
import TweetContent from '@/components/TweetContent.vue';
import PostPollPanel from '@/components/PostPollPanel.vue';
import PostMarkdown from '@/components/PostMarkdown.vue';
import { useCopyFeedback } from '@/composables/useCopyFeedback';

const preferenceStore = usePreferenceStore();
const tweetStore = useTweetStore(); // 2. 获取 store 实例
const { t, locale } = useAppLocale();
// 根据运行时配置决定是否启用 B13 多规格渐进式图片预览与 BlurHash 占位
const b13MediaEnabled = computed(
  () => useRuntimeConfig().public?.b13MediaMultipartEnabled === true
);

const localePath = useLocalePath();

// 向上派发的帖子交互事件：删除、回复、转发、点赞、收藏与个人主页置顶切换
const emit = defineEmits([
  'delete-tweet',
  'reply-tweet',
  'retweet-tweet',
  'like-tweet',
  'bookmark-tweet',
  'toggle-profile-pin'
]);

// focused 切换信息流紧凑布局与详情页全宽统计布局；keyboardNavigation 透出快捷键定位标记
const props = withDefaults(
  defineProps<{
    tweet: PostVM;
    showRelationContext?: boolean;
    pinnedOnProfile?: boolean;
    canManageProfilePin?: boolean;
    profilePinPending?: boolean;
    keyboardNavigation?: boolean;
    focused?: boolean;
  }>(),
  {
    showRelationContext: true,
    focused: false
  }
);

// 计算属性，判断这条推文是否属于当前登录用户
const isOwnTweet = computed(
  () => preferenceStore.isLoggedIn && props.tweet.author.id === preferenceStore.preferences.user.id
);

// 将帖子媒体拆分为公开可预览媒体（供网格与 Lightbox 使用）和需鉴权下载的私密附件
const mediaItems = computed(() => {
  return props.tweet.media.filter(media => media.privateFileName === undefined).map(media => {
    return {
      type: media.type,
      originalUrl: media.originalUrl,
      thumbnailUrl: media.thumbnailUrl,
      altText: media.altText,
      description: media.description,
      blurhash: media.blurhash,
      variants: media.variants
    };
  });
});
const privateAttachments = computed(() => props.tweet.media.filter(media => media.privateFileName !== undefined));

// 去除话题前缀 # 与空白字符，用于渲染可点击标签胶囊
const visibleTags = computed(() =>
  props.tweet.tags
    .map(tag => tag.trim().replace(/^#/, ''))
    .filter(Boolean)
);

const visibleLocation = computed(() =>
  props.tweet.location.trim()
);

const hasPostLabels = computed(
  () =>
    visibleTags.value.length > 0 ||
    visibleLocation.value.length > 0
);

// 格式化时间戳
const formattedDate = computed(() => formatFullTime(props.tweet.createdAt, locale.value));
const relativeDate = computed(() => formatRelativeTime(props.tweet.createdAt, locale.value));

// 信息流中超过 320 字或 8 行的纯文本折叠展示（Markdown 长文不在此处做截断）
const isLongPlainText = computed(() => {
  if (props.tweet.markdown) return false;
  const content = props.tweet.content || '';
  return content.length > 320 || content.split('\n').length > 8;
});
const isTextExpanded = ref(false);

// 本地乐观点赞状态与计数，通过 watch 与外部 props 同步以承接父级回滚或刷新
const localLiked = ref(
  props.tweet.viewer.hasLiked
);

const likeCount = ref(props.tweet.counts.likes);

watch(
  () => props.tweet.viewer.hasLiked,
  newValue => {
    localLiked.value = newValue;
  }
);

watch(
  () => props.tweet.counts.likes,
  newValue => {
    likeCount.value = newValue;
  }
);

// 收藏操作乐观意图锁：undefined 表示空闲，布尔值表示请求在途的目标态，回调落定后复位
const bookmarkIntent = ref<boolean>();
const localIsBookmarked = computed(() => bookmarkIntent.value ?? props.tweet.viewer.hasBookmarked);
const isDeleteDialogOpen = ref(false);
const isReportDialogOpen = ref(false);
const isSubmittingReport = ref(false);
const reportReason = ref<V2ModerationReportReason>('spam');
const reportDescription = ref('');

// 举报原因枚举顺序，与 moderation.filters.reasons.* 国际化键一一对应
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

function handleReply() {
  emit('reply-tweet', props.tweet);
}

function handleRetweet() {
  emit('retweet-tweet', props.tweet);
}

function handleLike() {
  localLiked.value = !localLiked.value; // 切换喜欢状态
  likeCount.value += localLiked.value ? 1 : -1; // 更新喜欢计数
  if (localLiked.value) {
    toast.success(t('post.feedback.liked'));
  }
  emit(
    'like-tweet',
    props.tweet,
    localLiked.value ? 'like' : 'unlike'
  );
}

/** 打开删除二次确认弹窗（仅本人帖子可触发）。 */
function handleDelete() {
  if (isOwnTweet.value) {
    isDeleteDialogOpen.value = true;
  }
}

/** 打开举报弹窗并重置原因与补充说明（本人帖子不可举报）。 */
function handleReport() {
  if (isOwnTweet.value) return;
  reportReason.value = 'spam';
  reportDescription.value = '';
  isReportDialogOpen.value = true;
}

/** 确认删除并派发事件交由父级列表或详情页执行实际删除接口。 */
function confirmDelete() {
  isDeleteDialogOpen.value = false;
  emit('delete-tweet', props.tweet.id);
}

/** 复制帖子详情绝对链接到剪贴板；若浏览器拒绝剪贴板权限则以 info toast 展示链接兜底。 */
async function handleShare(): Promise<void> {
  const path = localePath(`/tweet/${props.tweet.id}`);
  const url = import.meta.client ? new URL(path, window.location.origin).href : path;
  try {
    await navigator.clipboard.writeText(url);
    markShareCopied('share');
    toast.success(t('post.actionsExtra.linkCopied'));
  } catch {
    toast.info(url);
  }
}

const { isCopied: isShareCopied, markCopied: markShareCopied } = useCopyFeedback();

/** 乐观切换收藏状态并锁定按钮，待父级异步持久化完成且 props 更新（nextTick）后再释放锁。 */
function handleBookmark() {
  if (bookmarkIntent.value !== undefined) return;
  bookmarkIntent.value = !localIsBookmarked.value;
  emit('bookmark-tweet', props.tweet, bookmarkIntent.value ? 'mark' : 'unmark', async (saved?: boolean) => {
    await nextTick();
    bookmarkIntent.value = undefined;
    if (saved !== undefined) toast.success(t(saved ? 'post.feedback.bookmarked' : 'post.feedback.unbookmarked'));
  });
}

/** 提交帖子违规举报至审核接口，成功后关闭弹窗并重置表单。 */
async function submitReport() {
  if (isSubmittingReport.value) return;
  isSubmittingReport.value = true;

  try {
    await v2CreateReport({
      target_type: 'post',
      target_id: props.tweet.id,
      reason: reportReason.value,
      description:
        reportDescription.value.trim() || undefined,
      evidence_url: localePath(`/tweet/${props.tweet.id}`)
    });
    toast.success(t('post.feedback.reported'));
    isReportDialogOpen.value = false;
    reportDescription.value = '';
    reportReason.value = 'spam';
  } catch (error) {
    toast.error(
      error instanceof Error
        ? error.message
        : t('post.feedback.reportFailed')
    );
  } finally {
    isSubmittingReport.value = false;
  }
}

const feedbackBusy = ref(false);
/** 上报推荐系统负反馈（不感兴趣 / 减少类似内容），加锁防止重复提交。 */
async function sendRecommendationFeedback(action: RecommendationAction) {
  if (feedbackBusy.value) return;
  feedbackBusy.value = true;
  try {
    if (await v2SendRecommendationFeedback(props.tweet.id, action)) {
      toast.success(t('post.feedback.recommendationSaved'));
    } else {
      toast.error(t('post.feedback.recommendationFailed'));
    }
  } catch {
    toast.error(t('post.feedback.recommendationFailed'));
  } finally {
    feedbackBusy.value = false;
  }
}

const gallery = useMediaGallery();

/** 跳转帖子详情页，并预填充 tweetStore.selectedTweet 减少详情首屏等待。 */
function toTweetDetail(
  tweetId: string,
  selectedTweet: PostVM = props.tweet
) {
  const detailPath = localePath(`/tweet/${tweetId}`);
  tweetStore.setSelectedTweet(selectedTweet);
  navigateTo(detailPath);
}

/** 根据标签/地点点击路由到对应页面：以 # 开头跳转标签聚合页，否则跳转关键词搜索页。 */
function searchPosts(query: string) {
  const normalized = query.trim();
  if (!normalized) return;
  if (normalized.startsWith('#')) {
    const tag = normalized.slice(1).trim();
    if (!tag) return;
    void navigateTo(localePath(`/tags/${encodeURIComponent(tag)}`));
    return;
  }
  void navigateTo(
    localePath(
      `/tweet/search/${encodeURIComponent(normalized)}`
    )
  );
}

/** 关联原帖的关系类型，按 reply > quote > repost 优先级判定展示语境。 */
type RelatedTweetKind = 'reply' | 'quote' | 'repost';

const relatedTweetKind = computed<RelatedTweetKind | null>(() => {
  if (props.tweet.replyToPostId) return 'reply';
  if (props.tweet.quotedPostId) return 'quote';
  if (props.tweet.repostOfPostId) return 'repost';
  return null;
});

const relatedTweetId = computed(() => {
  if (!props.showRelationContext) return null;

  if (relatedTweetKind.value === 'reply') {
    return props.tweet.replyToPostId;
  }
  if (relatedTweetKind.value === 'quote') {
    return props.tweet.quotedPostId;
  }
  if (relatedTweetKind.value === 'repost') {
    return props.tweet.repostOfPostId;
  }
  return null;
});

const relatedTweetIcon = computed(() => {
  if (relatedTweetKind.value === 'reply') return MessageCircle;
  if (relatedTweetKind.value === 'quote') {
    return MessageSquareQuote;
  }
  return Repeat;
});

const relatedTweetLabel = computed(() => {
  if (relatedTweetKind.value === 'reply') {
    return t('post.relation.replyingTo');
  }
  if (relatedTweetKind.value === 'quote') {
    return t('post.relation.quoting');
  }
  return t('post.relation.reposting');
});

const relatedTweet = ref<PostVM | null>(null);
const relatedLoading = ref(false);
const relatedError = ref<string | null>(null);

/** 异步拉取被回复/引用/转发的原帖摘要，并通过比对当前 relatedTweetId 避免列表复用时的请求竞态。 */
async function fetchRelatedTweet() {
  const postId = relatedTweetId.value;
  if (!postId) {
    relatedTweet.value = null;
    relatedLoading.value = false;
    relatedError.value = null;
    return;
  }

  relatedLoading.value = true;
  relatedError.value = null;
  try {
    const result = await v2GetPost(postId);
    if (relatedTweetId.value === postId) {
      relatedTweet.value = result;
    }
  } catch (e) {
    if (relatedTweetId.value !== postId) return;
    relatedError.value =
      e instanceof Error
        ? e.message
        : t('post.relation.loadFailed');
    relatedTweet.value = null;
  } finally {
    if (relatedTweetId.value === postId) {
      relatedLoading.value = false;
    }
  }
}

// 帖子关联 ID 变化时立即重新拉取原帖预览上下文
watch(
  () => [
    props.tweet.postType,
    props.tweet.replyToPostId,
    props.tweet.quotedPostId,
    props.tweet.repostOfPostId
  ],
  () => fetchRelatedTweet(),
  { immediate: true }
);

const relatedAuthorHandle = computed(() => {
  return relatedTweet.value?.author.username
    ? `@${relatedTweet.value.author.username}`
    : '';
});

// 压缩换行并截断至 120 字符，作为关联原帖卡片内的紧凑摘要
const relatedExcerpt = computed(() => {
  const text: string = relatedTweet.value?.content || '';
  const compact = text.replace(/\n+/g, ' ').trim();
  const max = 120;
  return compact.length > max
    ? compact.slice(0, max) + '...'
    : compact;
});
</script>

<template>
  <article
    @click.stop="!focused && toTweetDetail(String(tweet.id))"
    :data-timeline-post="keyboardNavigation ? '' : undefined"
    :tabindex="keyboardNavigation ? -1 : undefined"
    class="bento-card group relative transition-colors duration-200"
    :class="
      focused
        ? 'p-5 cursor-default'
        : 'px-4 pt-4 pb-3 hover:shadow-[0_4px_16px_rgba(15,23,42,0.06)] dark:hover:bg-[#191C22] cursor-pointer focus-visible:outline-2 focus-visible:outline-ring'
    "
  >
    <p
      v-if="pinnedOnProfile"
      class="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"
      :class="focused ? '' : 'pl-11 sm:pl-14'"
    >
      <Pin class="size-3.5" />{{ t('post.profilePin.label') }}
    </p>

    <div
      class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3"
      :class="focused ? 'items-center' : 'items-start'"
    >
      <!-- Avatar -->
      <div
        class="pressable shrink-0"
        :class="focused ? 'col-start-1 row-start-1' : 'col-start-1 row-start-1 row-span-2 pt-0.5'"
        @click.stop="navigateTo(localePath(`/user/${tweet.author.id}/profile`))"
      >
        <UserAvatar
          :src="tweet.author.avatarUrl"
          :name="tweet.author.name"
          :username="tweet.author.username"
          :seed="tweet.author.id"
          :size="focused ? 'lg' : 'md'"
        />
      </div>

      <!-- Header Row -->
      <div
        class="col-start-2 row-start-1 flex min-w-0 justify-between gap-2"
        :class="focused ? 'items-center' : 'items-start'"
      >
        <div
          v-if="focused"
          class="flex min-w-0 flex-col"
        >
          <div class="flex items-center gap-1">
            <span
              class="cursor-pointer truncate text-[16px] font-semibold leading-tight text-foreground hover:underline"
              @click.stop="navigateTo(localePath(`/user/${tweet.author.id}/profile`))"
            >
              {{ tweet.author.name || tweet.author.username }}
            </span>
            <BadgeCheck
              v-if="tweet.author.verified"
              class="size-4 shrink-0 text-primary"
            />
          </div>
          <span
            class="cursor-pointer truncate text-[13px] text-[var(--ink-tertiary)] hover:underline"
            @click.stop="navigateTo(localePath(`/user/${tweet.author.id}/profile`))"
          >
            @{{ tweet.author.username }}
          </span>
        </div>

        <div
          v-else
          class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-0.5"
        >
          <span
            class="truncate text-[15px] font-semibold leading-tight text-foreground hover:underline"
            @click.stop="navigateTo(localePath(`/user/${tweet.author.id}/profile`))"
          >
            {{ tweet.author.name || tweet.author.username }}
          </span>
          <BadgeCheck
            v-if="tweet.author.verified"
            class="size-4 shrink-0 text-primary"
          />
          <span class="truncate text-[13px] text-[var(--ink-tertiary)]">
            @{{ tweet.author.username }}
          </span>
          <span class="text-xs text-[var(--ink-tertiary)]">·</span>
          <time
            :datetime="tweet.createdAt"
            :title="formattedDate"
            class="text-[13px] text-[var(--ink-tertiary)] hover:underline"
          >
            {{ relativeDate }}
          </time>
        </div>

          <div class="ml-auto flex shrink-0 items-center gap-1">
          <MotionAuthorFollow :author-id="tweet.author.id" :relation="tweet.author.relation" />
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="-mr-2 -mt-1 size-8 shrink-0 rounded-full text-muted-foreground opacity-70 transition-opacity hover:bg-primary/10 hover:text-primary hover:opacity-100"
                :aria-label="t('common.more')"
                @click.stop
              >
                <MoreHorizontal class="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-52 rounded-2xl p-1.5">
              <DropdownMenuItem
                v-if="!localIsBookmarked"
                :disabled="bookmarkIntent !== undefined"
              @click.stop="handleBookmark"
              >
                <BookmarkPlus class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.addBookmark') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-else
                :disabled="bookmarkIntent !== undefined"
              @click.stop="handleBookmark"
              >
                <BookmarkCheck class="mr-2 h-4 w-4 text-primary" />
                <span>{{ t('post.actions.removeBookmark') }}</span>
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              <DropdownMenuItem @select="navigateTo(localePath('/ai/knowledge'))">
                <BrainCircuit class="mr-2 h-4 w-4" />
                <span>{{ t('aiKnowledge.title') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem v-if="isOwnTweet && canManageProfilePin" :disabled="profilePinPending"
                @select="emit('toggle-profile-pin',tweet)">
                <component :is="pinnedOnProfile ? PinOff : Pin" class="mr-2 size-4" />
                <span>{{ t(pinnedOnProfile ? 'post.profilePin.clear' : 'post.profilePin.set') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-if="isOwnTweet"
                @select="navigateTo(localePath({ path: '/account/posts', query: { edit: String(tweet.id) } }))"
              >
                <Pencil class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.edit') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-if="isOwnTweet"
                @click.stop="handleDelete"
                class="text-destructive focus:text-destructive"
              >
                <Trash2 class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.delete') }}</span>
              </DropdownMenuItem>

              <DropdownMenuSeparator v-if="!isOwnTweet" />

              <DropdownMenuItem v-if="!isOwnTweet && preferenceStore.preferences.user.id > 0" :disabled="feedbackBusy"
                @select="sendRecommendationFeedback('not_interested')">
                <EyeOff class="mr-2 h-4 w-4" />
                <span>{{ t('post.feedback.notInterested') }}</span>
              </DropdownMenuItem>
              <DropdownMenuItem v-if="!isOwnTweet && preferenceStore.preferences.user.id > 0" :disabled="feedbackBusy"
                @select="sendRecommendationFeedback('show_less')">
                <ListFilter class="mr-2 h-4 w-4" />
                <span>{{ t('post.feedback.showLess') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-if="!isOwnTweet"
                @click.stop="handleReport"
                class="text-destructive focus:text-destructive"
              >
                <Flag class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.report') }}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          </div>
        </div>

      <!-- Content + Actions (indented under header in feed; full-width when focused) -->
      <div :class="focused ? 'col-span-2 row-start-2 mt-3 min-w-0' : 'col-start-2 row-start-2 min-w-0'">

        <!-- Relation context (Reply / Quote / Repost) -->
        <div
          v-if="relatedTweetId"
          class="mt-1.5 space-y-2"
        >
          <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <component :is="relatedTweetIcon" class="size-3.5" />
            <template v-if="relatedTweet && !relatedLoading">
              <span>{{ relatedTweetLabel }}</span>
              <NuxtLink
                :to="localePath(`/user/${relatedTweet.author.id}/profile`)"
                @click.stop
                class="font-medium text-foreground hover:underline"
              >
                {{ relatedAuthorHandle || t('post.relation.unknownUserHandle') }}
              </NuxtLink>
              <span>·</span>
              <NuxtLink
                :to="localePath(`/tweet/${relatedTweet.id}`)"
                @click.stop
                class="text-primary hover:underline"
              >
                {{ t('post.relation.viewOriginal') }}
              </NuxtLink>
            </template>
            <template v-else-if="relatedLoading">
              <span>{{ t('post.relation.loadingOriginal') }}</span>
            </template>
            <template v-else>
              <span>{{ relatedTweetLabel }}</span>
              <NuxtLink
                :to="localePath(`/tweet/${relatedTweetId}`)"
                @click.stop
                class="text-primary hover:underline"
              >
                {{ t('post.relation.viewOriginal') }}
              </NuxtLink>
            </template>
          </div>

          <div
            v-if="relatedTweet && !relatedLoading"
            class="bento-tile mt-2 p-3 transition-colors hover:bg-accent/70"
            @click.stop="toTweetDetail(String(relatedTweet.id), relatedTweet)"
          >
            <div class="mb-1 flex min-w-0 items-center gap-2 text-sm">
              <UserAvatar
                :src="relatedTweet.author.avatarUrl"
                :name="relatedTweet.author.name || relatedTweet.author.username"
                :username="relatedTweet.author.username"
                :seed="relatedTweet.author.id"
                size="xs"
              />
              <span class="truncate font-semibold">
                {{ relatedTweet.author.name || t('post.relation.unknownUser') }}
              </span>
              <span class="truncate text-xs text-[var(--ink-tertiary)]">
                {{ relatedAuthorHandle || t('post.relation.unknownUserHandle') }}
              </span>
            </div>
            <p class="text-sm leading-[1.6] text-foreground/85">
              {{ relatedExcerpt || t('post.relation.emptyContent') }}
            </p>
          </div>

          <div
            v-else-if="relatedError && !relatedLoading"
            class="bento-tile mt-2 p-3 text-xs text-muted-foreground"
          >
            {{ t('post.relation.originalUnavailable') }}
            <NuxtLink
              :to="localePath(`/tweet/${relatedTweetId}`)"
              @click.stop
              class="text-primary hover:underline"
            >
              {{ t('post.relation.tryOpenOriginal') }}
            </NuxtLink>
          </div>
        </div>

        <!-- Body -->
        <div
          class="text-foreground"
          :class="focused ? 'text-[17px] leading-[1.65]' : 'mt-1.5 text-[15.5px] leading-[1.62]'"
        >
          <PostMarkdown v-if="tweet.markdown" :source="tweet.markdown" />
          <div v-else :class="!focused && isLongPlainText && !isTextExpanded ? 'line-clamp-8' : ''">
            <TweetContent :content="tweet.content" />
          </div>
          <button
            v-if="!focused && isLongPlainText"
            type="button"
            class="mt-1 text-xs font-semibold text-primary hover:underline"
            @click.stop="isTextExpanded = !isTextExpanded"
          >
            {{ t(isTextExpanded ? 'post.actionsExtra.showLess' : 'post.actionsExtra.showMore') }}
          </button>
        </div>

        <LinkPreviewCard :text="tweet.content" :markdown="tweet.markdown" />
        <PostPollPanel v-if="tweet.poll" :key="tweet.poll.poll_id" :poll="tweet.poll" :post-id="tweet.id"
          :can-vote="preferenceStore.isLoggedIn" />

        <div
          v-if="hasPostLabels"
          class="mt-2.5 flex flex-wrap gap-1.5"
        >
          <button
            v-if="visibleLocation"
            type="button"
            class="inline-flex h-6 items-center gap-1 rounded-[6px] bg-secondary px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            @click.stop="searchPosts(visibleLocation)"
          >
            <MapPin class="h-3 w-3" />
            <span class="max-w-[12rem] truncate">{{ visibleLocation }}</span>
          </button>
          <button
            v-for="tag in visibleTags"
            :key="`tag-${tweet.id}-${tag}`"
            type="button"
            class="inline-flex h-6 items-center gap-1 rounded-[6px] bg-[var(--primary-soft)] px-2 text-xs font-medium text-primary transition-colors hover:opacity-85"
            @click.stop="searchPosts(`#${tag}`)"
          >
            <Hash class="h-3 w-3" />
            <span>{{ tag }}</span>
          </button>
        </div>

        <!-- 媒体展示区 -->
        <div v-if="privateAttachments.length" class="mt-2.5 flex flex-wrap gap-2">
          <PrivateMediaDownload
            v-for="item in privateAttachments"
            :key="item.id"
            :media-id="item.id"
            :file-name="item.privateFileName ?? ''"
          />
        </div>
        <div
          v-if="mediaItems.length > 0"
          class="mt-3 overflow-hidden rounded-[18px]"
        >
          <div
            class="grid gap-[3px] bg-background"
            :class="{
              'grid-cols-1': mediaItems.length === 1,
              'grid-cols-2': mediaItems.length >= 2,
              'h-72 sm:h-80': mediaItems.length === 2 || mediaItems.length === 3,
              'grid-rows-2 h-72 sm:h-80': mediaItems.length >= 4
            }"
          >
            <button type="button"
              v-for="(item, index) in mediaItems.slice(0, 4)"
              :key="item.originalUrl"
              class="group/media relative cursor-pointer overflow-hidden bg-muted"
              :class="{
                'max-h-[420px]': mediaItems.length === 1,
                'row-span-2': mediaItems.length === 3 && index === 0
              }"
              :data-media-url="item.originalUrl"
              @click.stop="gallery.show(index, $event)"
            >
              <B13MediaPreviewImage
                v-if="b13MediaEnabled && item.type === 'image'"
                :src="selectB13MediaPreviewUrl(item, mediaItems.length === 1 ? 'medium' : 'thumb', true)"
                :blurhash="item.blurhash"
                :alt="item.altText || t('post.media.thumbnailAlt')"
                img-class="h-full w-full object-cover transition-transform duration-300 ease-out group-hover/media:scale-[1.03]"
              />
              <img
                v-else
                :src="item.thumbnailUrl"
                class="h-full w-full object-cover transition-transform duration-300 ease-out group-hover/media:scale-[1.03]"
                :alt="item.altText || t('post.media.thumbnailAlt')"
              />

              <div
                v-if="item.type === 'video'"
                class="absolute inset-0 flex items-center justify-center bg-black/30 transition-colors group-hover/media:bg-black/40"
              >
                <PlayCircle class="h-12 w-12 text-white/90 drop-shadow-lg" />
              </div>

              <div
                v-if="mediaItems.length > 4 && index === 3"
                class="absolute inset-0 flex items-center justify-center bg-black/60"
              >
                <span class="text-2xl font-semibold text-white">
                  +{{ mediaItems.length - 4 }}
                </span>
              </div>
            </button>
          </div>
        </div>

        <!-- Focused Detail Mode: Timestamp + Stats Bar + Spaced Action Bar -->
        <template v-if="focused">
          <div class="mt-3 text-sm text-[var(--ink-tertiary)]">
            <time :datetime="tweet.createdAt">{{ formattedDate }}</time>
          </div>

          <div
            class="mt-3 flex flex-wrap items-center gap-5 border-y border-[var(--divider)] py-3 text-sm"
          >
            <span class="inline-flex items-center gap-1">
              <strong class="font-semibold tabular-nums text-foreground">
                <AnimatedNumber :value="tweet.counts.comments" />
              </strong>
              <span class="text-muted-foreground">{{ t('post.detail.commentsLabel') }}</span>
            </span>
            <span class="inline-flex items-center gap-1">
              <strong class="font-semibold tabular-nums text-foreground">
                <AnimatedNumber :value="tweet.counts.retweets" />
              </strong>
              <span class="text-muted-foreground">{{ t('post.detail.repostsLabel') }}</span>
            </span>
            <slot name="likers-stat">
              <span class="inline-flex items-center gap-1">
                <strong class="font-semibold tabular-nums text-foreground">
                  <AnimatedNumber :value="likeCount" />
                </strong>
                <span class="text-muted-foreground">{{ t('post.detail.likesLabel') }}</span>
              </span>
            </slot>
          </div>

          <div class="mt-1 flex items-center justify-around pt-1">
            <button
              type="button"
              class="group/btn pressable inline-flex size-10 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :aria-label="t('comment.reply')"
              @click.stop="handleReply"
            >
              <MessageCircle class="size-5" :stroke-width="1.75" />
            </button>

            <button
              type="button"
              class="group/btn pressable inline-flex size-10 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[var(--repost)]/10 hover:text-[var(--repost)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :aria-label="t('post.retweet.submit')"
              @click.stop="handleRetweet"
            >
              <Repeat :key="tweet.counts.retweets"
                class="w3-repost size-5"
                :stroke-width="1.75"
              />
            </button>

            <LikeButton
              :liked="localLiked"
              :count="likeCount"
              hide-count
              icon-class="size-5"
              @toggle="handleLike"
            />

            <button
              type="button"
              class="group/btn pressable inline-flex size-10 items-center justify-center rounded-full transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :class="localIsBookmarked ? 'text-primary' : 'text-muted-foreground hover:text-primary'"
              :aria-label="t(localIsBookmarked ? 'post.actions.removeBookmark' : 'post.actions.addBookmark')"
              :disabled="bookmarkIntent !== undefined"
              @click.stop="handleBookmark"
            >
              <component
                :is="localIsBookmarked ? BookmarkCheck : Bookmark"
                class="size-5 transition-transform duration-150"
                :class="{ 'w3-fold fill-primary/15': localIsBookmarked }"
                :stroke-width="1.75"
              />
            </button>

            <button
              type="button"
              class="group/btn pressable inline-flex size-10 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :aria-label="t('post.actionsExtra.share')"
              @click.stop="handleShare"
            >
              <span class="stateful-btn-stack">
                <span class="stateful-btn-layer" :data-active="isShareCopied('share') ? 'false' : 'true'" :aria-hidden="isShareCopied('share')">
                  <Share class="size-5" :stroke-width="1.75" />
                </span>
                <span class="stateful-btn-layer" :data-active="isShareCopied('share') ? 'true' : 'false'" :aria-hidden="!isShareCopied('share')">
                  <Check class="size-5 text-emerald-500" :stroke-width="2" />
                </span>
              </span>
            </button>
          </div>
        </template>

        <!-- Bento Quiet Feed Action Bar -->
        <div
          v-else
          class="mt-2.5 -ml-2 flex items-center gap-5 text-[13px]"
        >
          <button
            type="button"
            class="group/btn pressable inline-flex items-center gap-1 rounded-full py-1 pr-2 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            :aria-label="t('comment.reply')"
            data-timeline-action="reply"
            @click.stop="handleReply"
          >
            <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-primary/10">
              <MessageCircle class="size-[18px]" :stroke-width="1.75" />
            </span>
            <AnimatedNumber :value="tweet.counts.comments" hide-zero />
          </button>

          <button
            type="button"
            class="group/btn pressable inline-flex items-center gap-1 rounded-full py-1 pr-2 text-muted-foreground transition-colors hover:text-[var(--repost)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            :aria-label="t('post.retweet.submit')"
            @click.stop="handleRetweet"
          >
            <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-[var(--repost)]/10">
              <Repeat :key="tweet.counts.retweets"
                class="w3-repost size-[18px]"
                :stroke-width="1.75"
              />
            </span>
            <AnimatedNumber :value="tweet.counts.retweets" hide-zero />
          </button>

          <LikeButton
            data-timeline-action="like"
            :liked="localLiked"
            :count="likeCount"
            @toggle="handleLike"
          />

          <div class="ml-auto flex items-center gap-1">
            <button
              type="button"
              class="group/btn pressable inline-flex size-8 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :class="localIsBookmarked ? 'text-primary' : 'text-muted-foreground hover:text-primary'"
              :aria-label="t(localIsBookmarked ? 'post.actions.removeBookmark' : 'post.actions.addBookmark')"
              data-timeline-action="bookmark"
              :disabled="bookmarkIntent !== undefined"
              @click.stop="handleBookmark"
            >
              <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-primary/10">
                <component
                  :is="localIsBookmarked ? BookmarkCheck : Bookmark"
                  class="size-[18px] transition-transform duration-150"
                  :class="{ 'w3-fold fill-primary/15': localIsBookmarked }"
                  :stroke-width="1.75"
                />
              </span>
            </button>

            <button
              type="button"
              class="group/btn pressable inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :aria-label="t('post.actionsExtra.share')"
              @click.stop="handleShare"
            >
              <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-primary/10">
                <span class="stateful-btn-stack">
                  <span class="stateful-btn-layer" :data-active="isShareCopied('share') ? 'false' : 'true'" :aria-hidden="isShareCopied('share')">
                    <Share class="size-[17px]" :stroke-width="1.75" />
                  </span>
                  <span class="stateful-btn-layer" :data-active="isShareCopied('share') ? 'true' : 'false'" :aria-hidden="!isShareCopied('share')">
                    <Check class="size-[17px] text-emerald-500" :stroke-width="2" />
                  </span>
                </span>
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </article>
  <!-- 全屏媒体灯箱预览（支持从点击缩略图的 bounding rect 展开过渡） -->
  <Lightbox
    v-if="mediaItems.length > 0"
    v-model:open="gallery.open" :start-index="gallery.startIndex" :origin-rect="gallery.originRect"
    :items="mediaItems"
  />

  <!-- 删除帖子二次确认弹窗 -->
  <Dialog v-model:open="isDeleteDialogOpen">
    <DialogContent
      class="overflow-hidden p-0 sm:max-w-md"
    >
      <DialogHeader
        class="border-b border-[var(--divider)] px-5 py-3.5"
      >
        <DialogTitle class="flex items-center gap-2 text-base">
          <span
            class="flex h-7 w-7 items-center justify-center rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400"
          >
            <Trash2 class="h-4 w-4" />
          </span>
          {{ t('post.delete.title') }}
        </DialogTitle>
        <DialogDescription class="text-xs text-muted-foreground">
          {{ t('post.delete.description') }}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter
        class="border-t border-[var(--divider)] px-5 py-3.5"
      >
        <AppButton
          variant="secondary"
          size="sm"
          class="h-9 rounded-full"
          @click="isDeleteDialogOpen = false"
        >
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          variant="destructive"
          size="sm"
          class="h-9 rounded-full"
          @click="confirmDelete"
        >
          <Trash2 class="h-3.5 w-3.5" />
          {{ t('common.delete') }}
        </AppButton>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <!-- 举报他人帖子弹窗：选择违规分类并附带可选详细说明 -->
  <Dialog v-model:open="isReportDialogOpen">
    <DialogContent
      class="overflow-hidden p-0 sm:max-w-md"
    >
      <DialogHeader
        class="border-b border-[var(--divider)] px-5 py-3.5"
      >
        <DialogTitle class="flex items-center gap-2 text-base">
          <span
            class="flex h-7 w-7 items-center justify-center rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400"
          >
            <Flag class="h-4 w-4" />
          </span>
          {{ t('post.report.title') }}
        </DialogTitle>
        <DialogDescription class="text-xs text-muted-foreground">
          {{ t('post.report.description') }}
        </DialogDescription>
      </DialogHeader>

      <div class="grid gap-4 px-5 py-4">
        <div class="grid gap-2">
          <Label
            for="post-report-reason"
            class="text-xs font-medium"
          >
            {{ t('post.report.reasonLabel') }}
          </Label>
          <Select v-model="reportReason">
            <SelectTrigger
              id="post-report-reason"
              class="h-10 w-full rounded-[14px] border-0 bg-secondary dark:bg-secondary shadow-none"
            >
              <SelectValue
                :placeholder="t('post.report.reasonPlaceholder')"
              />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="reason in reportReasons"
                :key="reason"
                :value="reason"
              >
                {{
                  t(`moderation.filters.reasons.${reason}`)
                }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div class="grid gap-2">
          <Label
            for="post-report-description"
            class="text-xs font-medium"
          >
            {{ t('post.report.descriptionLabel') }}
          </Label>
          <Textarea
            id="post-report-description"
            v-model="reportDescription"
            :placeholder="t('post.report.descriptionPlaceholder')"
            class="min-h-24 resize-none rounded-[14px] border-0 bg-secondary dark:bg-secondary shadow-none"
            maxlength="1000"
          />
          <p class="text-[11px] text-muted-foreground">
            {{
              t('post.report.descriptionHint', {
                count: reportDescription.length
              })
            }}
          </p>
        </div>
      </div>

      <DialogFooter
        class="border-t border-[var(--divider)] px-5 py-3.5"
      >
        <AppButton
          variant="secondary"
          size="sm"
          class="h-9 rounded-full"
          :disabled="isSubmittingReport"
          @click="isReportDialogOpen = false"
        >
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          variant="destructive"
          size="sm"
          class="h-9 rounded-full"
          :disabled="isSubmittingReport"
          @click="submitReport"
        >
          <Loader2
            v-if="isSubmittingReport"
            class="h-3.5 w-3.5 animate-spin"
          />
          <Flag v-else class="h-3.5 w-3.5" />
          {{
            isSubmittingReport
              ? t('post.report.submitting')
              : t('post.report.submit')
          }}
        </AppButton>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
/* 四图及以上网格强制两行等分，避免不同纵横比图片撑开单行高度 */
.grid-rows-2 {
  grid-template-rows: repeat(2, minmax(0, 1fr));
}
</style>


