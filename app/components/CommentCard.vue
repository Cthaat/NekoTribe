<!--
  文件职责：可自递归的单条评论卡片组件，负责渲染评论主体、层级连接线、点赞按钮、行内折叠回复框及子评论树。
  核心流程：根据层级计算封顶缩进 -> 兼容受控点赞（pendingLikeIds）与本地乐观点赞两种模式 -> 递归渲染 children 子节点并透传操作事件。
  上下游交互：由 CommentSection.vue 渲染顶层评论；接收 NestedCommentVM、权限开关及可选异步 submitReply 回调，向上派发 like-comment、submit-reply 与 delete-comment 事件。
-->
<script setup lang="ts">
import { ref, computed } from 'vue';
import type { PropType } from 'vue';
import type { NestedCommentVM } from '@/types/posts';
import UserAvatar from '@/components/UserAvatar.vue';
import LikeButton from '@/components/motion/LikeButton.vue';
import { formatFullTime, formatRelativeTime } from '@/utils/relativeTime';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import AppSendButton from '@/components/app/AppSendButton.vue';
import { MessageSquare, Trash2 } from 'lucide-vue-next';

const { t, locale } = useAppLocale();

/** 显式命名组件以支持模板内的自递归渲染（子评论嵌套） */
defineOptions({
  name: 'CommentCard'
});

/** 组件入参：评论树节点、当前嵌套深度、删除/回复开关、并发点赞锁集合与异步回复回调 */
const props = defineProps({
  comment: {
    type: Object as PropType<NestedCommentVM>,
    required: true
  },
  level: {
    type: Number,
    default: 0
  },
  enableDelete: {
    type: Boolean,
    default: false
  },
  pendingLikeIds: {
    type: Object as PropType<ReadonlySet<number>>,
    default: undefined
  },
  submitReply: {
    type: Function as PropType<(parentCommentId: number, content: string) => Promise<boolean>>,
    default: undefined
  },
  allowReply: {
    type: Boolean,
    default: true
  }
});

const emit = defineEmits([
  'like-comment',
  'submit-reply',
  'delete-comment'
]);

const isReplyBoxOpen = ref(false);
const replyContent = ref('');
const isReplyInputFocused = ref(false);
const replyPending = ref(false);

/** 非受控模式下的本地乐观点赞状态；当父级传入 pendingLikeIds 时改由 props 驱动 */
const localIsLiked = ref(props.comment.viewer.hasLiked);
const localLikesCount = ref(props.comment.counts.likes);
const isLiked = computed(() =>
  props.pendingLikeIds ? props.comment.viewer.hasLiked : localIsLiked.value
);
const likesCount = computed(() =>
  props.pendingLikeIds ? props.comment.counts.likes : localLikesCount.value
);
/** 当前评论是否正处于点赞请求进行态，用于禁用按钮防止重复提交 */
const likePending = computed(() =>
  props.pendingLikeIds?.has(props.comment.id) ?? false
);

const formattedDate = computed(() => formatFullTime(props.comment.createdAt, locale.value));
const relativeDate = computed(() => formatRelativeTime(props.comment.createdAt, locale.value));

/** 按嵌套深度递增左缩进，最多封顶至 4 层（96px）以防深层回复挤压窄屏内容区 */
const indentationStyle = computed(() => ({
  paddingLeft: `${Math.min(props.level, 4) * 24}px`
}));

const fallbackInitial = computed(() => {
  const source =
    props.comment.author.name || props.comment.author.username || '?';
  return source.slice(0, 1).toUpperCase();
});

/** 切换行内回复框显隐并清空残留草稿，提交进行中禁止切换 */
function toggleReplyBox() {
  if (replyPending.value) return;
  isReplyBoxOpen.value = !isReplyBoxOpen.value;
  replyContent.value = '';
}

/** 触发点赞/取消点赞；非受控模式下立即本地乐观更新，随后统一通知父组件持久化 */
function handleLike() {
  if (likePending.value) return;
  const liked = !isLiked.value;
  if (!props.pendingLikeIds) {
    localIsLiked.value = liked;
    localLikesCount.value += liked ? 1 : -1;
  }

  emit('like-comment', {
    commentId: props.comment.id,
    action: liked ? 'likeComment' : 'unlikeComment'
  });
}

/**
 * 提交对当前评论的回复。
 * 若父级注入了异步 submitReply 回调，则锁定输入并等待返回 true 后再收起清空；否则回退派发 submit-reply 事件。
 */
async function handleSubmitReply() {
  if (!props.allowReply || replyPending.value || !replyContent.value.trim()) return;
  if (props.submitReply) {
    replyPending.value = true;
    try {
      if (!(await props.submitReply(props.comment.id, replyContent.value))) return;
    } finally {
      replyPending.value = false;
    }
  } else {
    emit('submit-reply', {
      parentCommentId: props.comment.id,
      content: replyContent.value
    });
  }
  isReplyBoxOpen.value = false;
  replyContent.value = '';
}

/** 派发删除当前评论事件，由上层执行确认与接口调用 */
function handleDelete() {
  emit('delete-comment', props.comment.id);
}

/** 延迟 200ms 清除聚焦高亮态，避免点击下方发送/取消按钮时因先失焦产生闪烁 */
function handleReplyBlur() {
  globalThis.setTimeout(() => {
    isReplyInputFocused.value = false;
  }, 200);
}
</script>

<template>
  <div
    :id="`comment-${comment.id}`"
    class="relative flex min-w-0 flex-col"
    :class="level === 0 ? 'overflow-hidden rounded-[20px] bg-card shadow-[0_1px_3px_rgba(15,23,42,0.03)] dark:shadow-none' : ''"
    :style="indentationStyle"
  >
    <div
      v-if="level > 0"
      class="pointer-events-none absolute -left-3 top-2 bottom-2 w-0.5 rounded-full bg-accent"
      aria-hidden="true"
    />

    <div
      class="group/comment min-w-0 px-4 py-3.5 transition-colors duration-150"
    >
      <div class="flex min-w-0 items-start gap-3">
        <div class="flex shrink-0 flex-col items-center self-stretch">
          <UserAvatar
            :src="comment.author.avatarUrl"
            :name="comment.author.name"
            :username="comment.author.username"
            :seed="comment.author.id"
            size="sm"
          />
          <div
            v-if="comment.children && comment.children.length > 0"
            class="mt-1.5 w-0.5 flex-1 rounded-full bg-accent"
            aria-hidden="true"
          />
        </div>

        <div class="min-w-0 flex-1">
          <div class="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm">
            <span class="truncate font-semibold text-foreground">
              {{ comment.author.name }}
            </span>
            <span class="truncate text-xs text-[var(--ink-tertiary)]">
              @{{ comment.author.username }}
            </span>
            <span class="text-xs text-[var(--ink-tertiary)]">·</span>
            <time
              :datetime="comment.createdAt"
              :title="formattedDate"
              class="text-xs text-[var(--ink-tertiary)]"
            >
              {{ relativeDate }}
            </time>
          </div>

          <p
            class="mt-1 whitespace-pre-wrap break-words text-[15px] leading-[1.62] text-foreground"
          >
            {{ comment.content }}
          </p>

          <div class="mt-1.5 -ml-1.5 flex items-center gap-2">
            <LikeButton
              :liked="isLiked"
              :count="likesCount"
              :disabled="likePending"
              icon-class="size-4"
              @toggle="handleLike"
            />
            <Button
              v-if="allowReply"
              variant="ghost"
                size="icon"
                class="size-8 text-muted-foreground hover:text-foreground"
                :aria-label="t('comment.reply')"
                :title="t('comment.reply')"
                :aria-expanded="isReplyBoxOpen"
                :disabled="replyPending"
              @click="toggleReplyBox"
            >
              <MessageSquare class="h-3.5 w-3.5" />
            </Button>
            <Button
              v-if="enableDelete && comment.viewer.canDelete"
              variant="ghost"
                size="icon"
                class="size-8 text-muted-foreground hover:text-destructive"
                :aria-label="t('comment.delete')"
                :title="t('comment.delete')"
              @click="handleDelete"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </Button>
          </div>

          <Transition
            enter-active-class="transition duration-200 ease-out"
            enter-from-class="opacity-0 -translate-y-1"
            enter-to-class="opacity-100 translate-y-0"
            leave-active-class="transition duration-150 ease-in"
            leave-from-class="opacity-100 translate-y-0"
            leave-to-class="opacity-0 -translate-y-1"
          >
            <div
              v-if="allowReply && isReplyBoxOpen"
              class="mt-2.5 rounded-2xl bg-secondary p-3 transition-colors"
              :class="{ 'ring-1 ring-primary/25': isReplyInputFocused }"
            >
              <Textarea
                v-model="replyContent"
                :disabled="replyPending"
                :placeholder="t('comment.replyPlaceholder')"
                class="min-h-[60px] resize-none border-none bg-transparent p-0 text-sm leading-[1.6] shadow-none focus-visible:ring-0"
                @focus="isReplyInputFocused = true"
                @blur="handleReplyBlur"
              />
              <div
                class="mt-2 flex items-center justify-between gap-2 border-t border-[var(--divider)] pt-2"
              >
                <span class="text-xs tabular-nums text-[var(--ink-tertiary)]">
                  {{ replyContent.length }}
                </span>
                <div class="flex items-center gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    class="h-8 rounded-full"
                    :disabled="replyPending"
                    @click="toggleReplyBox"
                  >
                    {{ t('common.cancel') }}
                  </Button>
                  <AppSendButton
                    size="sm"
                    class="h-8 rounded-full font-semibold"
                    :disabled="replyPending || !replyContent.trim()"
                    @click="handleSubmitReply"
                  >
                    {{ t('comment.submitReply') }}
                  </AppSendButton>
                </div>
              </div>
            </div>
          </Transition>
        </div>
      </div>
    </div>

    <!-- 递归渲染当前评论的直接子回复，递增层级并透传全部权限与事件 -->
    <div
      v-if="comment.children && comment.children.length > 0"
      class="pb-2"
    >
      <CommentCard
        v-for="childComment in comment.children"
        :key="childComment.id"
        :comment="childComment"
        :level="level + 1"
        :enable-delete="enableDelete"
        :allow-reply="allowReply"
        :pending-like-ids="pendingLikeIds"
        :submit-reply="submitReply"
        @like-comment="$emit('like-comment', $event)"
        @submit-reply="$emit('submit-reply', $event)"
        @delete-comment="$emit('delete-comment', $event)"
      />
    </div>
  </div>
</template>
