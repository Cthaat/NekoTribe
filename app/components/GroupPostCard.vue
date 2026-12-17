<!--
  群组帖子卡片组件（GroupPostCard）
  职责：渲染单条群组帖子，支持可选的群组来源条、作者信息与关注按钮、置顶/角色徽章、Markdown 或纯文本正文、链接预览、群投票、4 格媒体画廊（联动 Lightbox 灯箱）及点赞/评论/扩展动作/分享底栏。
  上游/下游：被群组帖子流和 GroupDetailModal 复用；所有变更操作以 like / comment / pin / unpin / delete / report / share 事件上抛给外层容器。
  关键不变量：readOnly 模式禁止点赞与管理写操作并隐藏关注按钮；mutationPending 期间禁用变更按钮防重入；卡片内仅展示前 4 个媒体缩略图，点击灯箱后可浏览完整媒体列表。
-->
<script setup lang="ts">
import { ref, computed } from 'vue';
import {
  Heart,
  MessageCircle,
  MoreHorizontal,
  Pin,
  Trash2,
  Flag,
  Share2,
  Play
} from 'lucide-vue-next';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader
} from '@/components/ui/card';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { toast } from 'vue-sonner';
import type { GroupPost } from '@/types/groups';
import PostPollPanel from '@/components/PostPollPanel.vue';
import PostMarkdown from '@/components/PostMarkdown.vue';

export type { GroupPost } from '@/types/groups';
const { t, locale } = useAppLocale();
const localePath = useLocalePath();

const viewer = usePreferenceStore();
const props = defineProps<{
  post: GroupPost;
  canManage?: boolean;
  isAuthor?: boolean;
  readOnly?: boolean;
  mutationPending?: boolean;
  canVote?: boolean;
  hideMenu?: boolean;
}>();

const emit = defineEmits<{
  (e: 'like', id: number): void;
  (e: 'comment', id: number): void;
  (e: 'pin', id: number): void;
  (e: 'unpin', id: number): void;
  (e: 'delete', id: number): void;
  (e: 'report', id: number): void;
  (e: 'share', id: number): void;
}>();

// 媒体灯箱状态控制器，并将帖子媒体数组转换为 Lightbox 所需的标准条目结构
const gallery = useMediaGallery();
const mediaItems = computed(() => (props.post.media ?? []).map(media => ({
  type: media.type, originalUrl: media.url, thumbnailUrl: media.thumbnail || media.url
})));
const groupContext = computed(() => props.post.group);

// 相对时间格式化：7 天内显示“分钟/小时/天前”，超过 7 天回落为本地化月日格式
const formatTime = (dateStr: string) => {
  const date = new Date(dateStr);
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const hours = Math.floor(diff / (1000 * 60 * 60));

  if (hours < 1) {
    const minutes = Math.floor(diff / (1000 * 60));
    return t('time.minutesAgo', { count: minutes });
  } else if (hours < 24) {
    return t('time.hoursAgo', { count: hours });
  } else {
    const days = Math.floor(hours / 24);
    if (days < 7) {
      return t('time.daysAgo', { count: days });
    }
    return date.toLocaleDateString(
      locale.value === 'zh' ? 'zh-CN' : 'en-US',
      {
        month: 'short',
        day: 'numeric'
      }
    );
  }
};

// 仅为群主、管理员或版主生成角色徽章配置，普通成员返回 null 不展示徽章
const roleBadge = computed(() => {
  const role = props.post.author.role;
  if (role === 'owner') {
    return {
      text: t('groups.detail.owner'),
      class:
        'border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300'
    };
  }
  if (role === 'admin' || role === 'moderator') {
    return {
      text: t('groups.member.roles.admin'),
      class:
        'border-sky-200/60 bg-sky-100/60 text-sky-700 dark:border-sky-900/40 dark:bg-sky-950/40 dark:text-sky-300'
    };
  }
  return null;
});

const authorInitial = computed(() => {
  const source = props.post.author.nickname || props.post.author.username || '?';
  return source.slice(0, 1).toUpperCase();
});

const groupInitial = computed(() => {
  const source = props.post.group?.name || '?';
  return source.slice(0, 1).toUpperCase();
});

// 互动与管理事件派发（根据当前置顶状态自动区分 pin / unpin）
const handleLike = () => {
  emit('like', props.post.id);
};

const handleComment = () => emit('comment', props.post.id);

const handlePin = () => {
  if (props.post.isPinned) {
    emit('unpin', props.post.id);
  } else {
    emit('pin', props.post.id);
  }
};

const handleDelete = () => {
  emit('delete', props.post.id);
};

const handleReport = () => emit('report', props.post.id);
const handleShare = () => emit('share', props.post.id);

// 校验作者 ID 为有效正数后导航至其个人资料页
const openAuthorProfile = () => {
  if (!Number.isFinite(props.post.author.id) || props.post.author.id <= 0) {
    return;
  }
  void navigateTo(localePath(`/user/${props.post.author.id}/profile`));
};
</script>

<template>
  <Card
    :class="[
      'group/post overflow-hidden rounded-xl border border-border/60 bg-card py-0 shadow-none transition-all duration-200 hover:border-border hover:shadow-md',
      post.isPinned && 'border-primary/40 bg-primary/[0.02]'
    ]"
  >
    <!-- 帖子头部：可选跨群聚合上下文条、作者资料、快捷关注及更多操作菜单 -->
    <CardHeader class="space-y-3 px-4 pt-4 pb-2">
      <div
        v-if="groupContext"
        class="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5"
      >
        <Avatar class="h-5 w-5 ring-1 ring-border">
          <AvatarImage
            :src="groupContext.avatar"
            :alt="groupContext.name"
          />
          <AvatarFallback class="text-[10px]">
            {{ groupInitial }}
          </AvatarFallback>
        </Avatar>
        <span class="min-w-0 truncate text-xs font-medium">
          {{ groupContext.name }}
        </span>
        <span
          v-if="groupContext.canManage"
          class="ml-auto inline-flex h-5 items-center gap-1 rounded-full border border-border/60 bg-background px-1.5 text-[10px] font-medium text-muted-foreground"
        >
          {{ t('groups.posts.manageable') }}
        </span>
      </div>

      <div class="flex items-start justify-between gap-2">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left"
          @click="openAuthorProfile"
        >
          <Avatar class="h-10 w-10 shrink-0 ring-1 ring-border">
            <AvatarImage
              :src="post.author.avatar"
              :alt="post.author.nickname"
            />
            <AvatarFallback class="text-xs">
              {{ authorInitial }}
            </AvatarFallback>
          </Avatar>
          <div class="min-w-0">
            <div class="flex min-w-0 items-center gap-1.5">
              <span class="truncate text-sm font-semibold">
                {{ post.author.nickname }}
              </span>
              <span
                v-if="roleBadge"
                :class="[
                  'inline-flex shrink-0 items-center rounded-full border px-1.5 py-0 text-[10px] font-medium',
                  roleBadge.class
                ]"
              >
                {{ roleBadge.text }}
              </span>
              <span
                v-if="post.isPinned"
                class="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-1.5 py-0 text-[10px] font-medium text-muted-foreground"
              >
                <Pin class="h-2.5 w-2.5" />
                {{ t('groups.post.pinned') }}
              </span>
            </div>
            <div class="text-xs text-muted-foreground">
              @{{ post.author.username }} · {{ formatTime(post.createdAt) }}
            </div>
          </div>
        </button>

        <MotionAuthorFollow v-if="!readOnly && !isAuthor" :key="post.author.id" :author-id="post.author.id" :relation="post.author.relation" />
        <DropdownMenu v-if="!hideMenu">
          <DropdownMenuTrigger as-child>
            <Button
              variant="ghost"
              size="icon"
              class="size-8 shrink-0 text-muted-foreground hover:text-foreground"
              :aria-label="t('common.more')"
            >
              <MoreHorizontal class="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="w-48">
            <DropdownMenuItem @click="handleShare">
              <Share2 class="w3-repost h-4 w-4" />
              {{ t('groups.post.actions.share') }}
            </DropdownMenuItem>
            <DropdownMenuSeparator v-if="!readOnly && (canManage || isAuthor)" />
            <DropdownMenuItem
              v-if="!readOnly && canManage"
              :disabled="mutationPending"
              @click="handlePin"
            >
              <Pin class="h-4 w-4" />
              {{
                post.isPinned
                  ? t('groups.post.actions.unpin')
                  : t('groups.post.actions.pin')
              }}
            </DropdownMenuItem>
            <DropdownMenuItem
              v-if="!readOnly && (canManage || isAuthor)"
              :disabled="mutationPending"
              class="text-destructive focus:text-destructive"
              @click="handleDelete"
            >
              <Trash2 class="h-4 w-4" />
              {{ t('groups.post.actions.delete') }}
            </DropdownMenuItem>
            <DropdownMenuSeparator v-if="!isAuthor" />
            <DropdownMenuItem
              v-if="!isAuthor"
              @click="handleReport"
            >
              <Flag class="h-4 w-4" />
              {{ t('groups.post.actions.report') }}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </CardHeader>

    <!-- 帖子正文区：优先渲染 Markdown，附带首链预览、投票面板与最多 4 格媒体画廊 -->
    <CardContent class="px-4 pb-3 pt-0">
      <PostMarkdown v-if="post.markdown" :source="post.markdown" />
      <p v-else class="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
        {{ post.content }}
      </p>
      <LinkPreviewCard :text="post.content" :markdown="post.markdown" />
      <PostPollPanel v-if="post.poll && post.groupId" :key="post.poll.poll_id" :poll="post.poll" :post-id="post.id"
        :group-id="post.groupId" :can-vote="canVote === true" />

      <div
        v-if="post.media && post.media.length > 0"
        class="mt-3 grid gap-px overflow-hidden rounded-xl border border-border/60 bg-border"
        :class="{
          'grid-cols-1': post.media.length === 1,
          'grid-cols-2': post.media.length >= 2
        }"
      >
        <button type="button"
          :data-media-url="media.url"
          @click.stop="gallery.show(index, $event)"
          v-for="(media, index) in post.media.slice(0, 4)"
          :key="index"
          class="group/media relative aspect-video overflow-hidden bg-muted"
        >
          <img
            :src="media.thumbnail || media.url"
            :alt="t('groups.post.mediaAlt', { index: index + 1 })"
            class="h-full w-full object-cover transition-transform duration-300 ease-out group-hover/media:scale-105"
          />
          <div
            v-if="media.type === 'video'"
            class="absolute inset-0 flex items-center justify-center bg-black/30"
          >
            <div
              class="flex h-10 w-10 items-center justify-center rounded-full bg-white/90 text-foreground shadow-md"
            >
              <Play class="ml-0.5 h-4 w-4 fill-current" />
            </div>
          </div>
        </button>
      </div>
    </CardContent>

    <!-- 帖子底栏：点赞、评论、已登录扩展互动动作及分享按钮 -->
    <CardFooter
      class="flex items-center justify-between gap-1 border-t border-border/40 bg-muted/20 px-2 py-1"
    >
      <Button
        variant="ghost"
        size="sm"
        class="flex h-9 flex-1 items-center justify-center gap-2 rounded-md text-muted-foreground transition-colors hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
        :class="{ 'text-rose-600 dark:text-rose-400': post.isLiked }"
        :disabled="readOnly || mutationPending"
        @click="handleLike"
      >
        <Heart
          class="h-4 w-4"
          :class="{ 'fill-rose-600 dark:fill-rose-400': post.isLiked }"
        />
        <span class="tabular-nums text-xs font-medium">
          <MotionAnimatedNumber :value="post.likeCount" />
        </span>
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="flex h-9 flex-1 items-center justify-center gap-2 rounded-md text-muted-foreground transition-colors hover:bg-sky-500/10 hover:text-sky-600 dark:hover:text-sky-400"
        @click="handleComment"
      >
        <MessageCircle class="h-4 w-4" />
        <span class="tabular-nums text-xs font-medium">
          <MotionAnimatedNumber :value="post.commentCount" />
        </span>
      </Button>
      <MotionGroupPostActions v-if="viewer.isLoggedIn && post.groupId" :key="`${viewer.preferences.user.id}:${post.groupId}:${post.id}`"
        :actor="viewer.preferences.user.id" :group-id="post.groupId" :post-id="post.id" />
      <Button
        variant="ghost"
        size="sm"
        class="h-9 flex-1 rounded-full text-muted-foreground"
        :aria-label="t('groups.post.actions.share')"
        @click="handleShare"
      >
        <Share2 class="w3-repost h-4 w-4" />
      </Button>
    </CardFooter>
    <!-- 按需挂载媒体灯箱，传入点击缩略图时的起始坐标用于 FLIP 缩放动效 -->
    <Lightbox v-if="gallery.open" v-model:open="gallery.open" :start-index="gallery.startIndex" :origin-rect="gallery.originRect" :items="mediaItems" />
  </Card>
</template>
