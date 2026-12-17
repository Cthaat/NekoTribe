<!--
  文件职责：帖子评论区容器组件，整合顶层发表评论输入卡、平铺评论到嵌套树的构建及评论列表/空状态展示。
  核心流程：将父级传入的扁平 CommentVM[] 通过 flatToTree 组装为 NestedCommentVM[] -> 渲染 CommentCard 树 -> 统一处理评论长度/UTF-8 字节数校验与异步或事件模式提交。
  上下游交互：从 usePreferenceStore 读取当前用户头像信息；向下传递权限与回调给 CommentCard，向上派发 like-comment、submit-reply、send-reply、delete-comment 事件。
-->
<script setup lang="ts">
import { ref, computed } from 'vue';
import type { PropType } from 'vue';
import type {
  CommentVM,
  NestedCommentVM
} from '@/types/posts';
import { toast } from 'vue-sonner';
import CommentCard from './CommentCard.vue';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import UserAvatar from '@/components/UserAvatar.vue';
import { Textarea } from '@/components/ui/textarea';
import AppSendButton from '@/components/app/AppSendButton.vue';
import { Button } from '@/components/ui/button';
import { usePreferenceStore } from '@/stores/user';

const { t } = useAppLocale();
const preferenceStore = usePreferenceStore();
/** 当前登录用户展示信息，用于评论输入卡左侧头像预览 */
const viewerAvatar = computed(() => preferenceStore.preferences.user.avatarUrl);
const viewerName = computed(() => preferenceStore.preferences.user.name || preferenceStore.preferences.user.username);
const viewerSeed = computed(() => preferenceStore.preferences.user.id || 1);

/** 组件入参：扁平评论列表、帖子 ID、交互权限、长度/字节限制及可选异步提交函数 */
const props = defineProps({
  comments: {
    type: Array as PropType<CommentVM[]>,
    required: true
  },
  postId: {
    type: [String, Number],
    required: true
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
  submitComment: {
    type: Function as PropType<(content: string) => Promise<boolean>>,
    default: undefined
  },
  allowComment: {
    type: Boolean,
    default: true
  },
  showHeader: {
    type: Boolean,
    default: true
  },
  commentByteLimit: {
    type: Number,
    default: undefined
  }
});

const emit = defineEmits([
  'like-comment',
  'submit-reply',
  'send-reply',
  'delete-comment'
]);

const newCommentContent = ref('');
const isSubmitting = ref(false);
const isCommentInputFocused = ref(false);

/** 默认最大字符数；当外部传入 commentByteLimit 时切换为按 trim 后 UTF-8 字节数计数 */
const MAX_LENGTH = 500;
const commentLength = computed(() => props.commentByteLimit === undefined
  ? newCommentContent.value.length
  : new TextEncoder().encode(newCommentContent.value.trim()).length);
const commentLimit = computed(() => props.commentByteLimit ?? MAX_LENGTH);

/**
 * 将平铺评论列表转换为嵌套树结构（O(n) 两遍扫描）。
 * 若某条回复的 parentCommentId 不在当前列表中（例如父评论已被删除或分页缺失），则降级挂载到根节点避免孤儿评论丢失。
 */
function flatToTree(list: CommentVM[]): NestedCommentVM[] {
  const map: Record<number, NestedCommentVM> = {};
  const roots: NestedCommentVM[] = [];

  // 第一遍：为每条评论创建带空 children 数组的浅拷贝节点索引
  for (const item of list) {
    map[item.id] = { ...item, children: [] };
  }

  // 第二遍：按 parentCommentId 建立父子链接，找不到父节点时回退为顶层根评论
  for (const item of list) {
    const current = map[item.id];
    if (!current) continue;

    if (item.parentCommentId) {
      const parent = map[item.parentCommentId];
      if (parent) {
        parent.children.push(current);
      } else {
        roots.push(current);
      }
    } else {
      roots.push(current);
    }
  }
  return roots;
}

/** 供模板渲染的嵌套评论树缓存 */
const nestedComments = computed(() =>
  flatToTree(props.comments)
);

/** 转发子评论点赞动作；仅在非受控模式下本地弹出成功提示，受控模式交由上层统一反馈 */
async function handleLikeComment({
  commentId,
  action
}: {
  commentId: string | number;
  action: 'likeComment' | 'unlikeComment';
}) {
  if (!props.pendingLikeIds) {
    toast.success(
      t(
        action === 'likeComment'
          ? 'comment.feedback.liked'
          : 'comment.feedback.unliked',
        { id: Number(commentId) }
      )
    );
  }
  emit('like-comment', commentId, action);
}

/** 兼容旧事件模式（未注入 submitReply 时）的子评论回复派发逻辑 */
async function handleSubmitReply({
  parentCommentId,
  content
}: {
  parentCommentId: string | number;
  content: string;
}) {
  isSubmitting.value = true;
  try {
    toast.success(t('comment.feedback.replySubmitted'));
    emit('submit-reply', parentCommentId, content);
  } catch (err) {
    toast.error(t('comment.feedback.replyFailed'));
  } finally {
    isSubmitting.value = false;
  }
}

function handleDeleteComment(commentId: string | number) {
  emit('delete-comment', commentId);
}

/**
 * 提交顶层评论。
 * 校验权限、非空与长度/字节上限后上锁；若使用异步 submitComment 且返回 false 则保留草稿供用户修正重试。
 */
async function handleSubmitTweetReply() {
  if (!props.allowComment || isSubmitting.value || !newCommentContent.value.trim() ||
      commentLength.value > commentLimit.value) return;

  isSubmitting.value = true;
  try {
    if (props.submitComment) {
      if (!(await props.submitComment(newCommentContent.value))) return;
    } else {
      toast.success(t('comment.feedback.submitted'));
      emit('send-reply', newCommentContent.value);
    }
    newCommentContent.value = '';
  } catch (err) {
    toast.error(t('comment.feedback.replyFailed'));
  } finally {
    isSubmitting.value = false;
  }
}

/** 延迟 200ms 退出聚焦态，防止点击发送或取消按钮前操作栏被提前收起 */
function handleCommentInputBlur() {
  globalThis.setTimeout(() => {
    isCommentInputFocused.value = false;
  }, 200);
}
</script>

<template>
  <div class="w-full min-w-0 space-y-3">
    <!-- 顶层发表评论输入卡片 -->
    <div
      v-if="allowComment"
      class="flex items-start gap-3 rounded-[20px] bg-card p-3.5 shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition-all duration-200 dark:shadow-none"
      :class="{ 'ring-1 ring-primary/25': isCommentInputFocused }"
    >
      <UserAvatar
        :src="viewerAvatar"
        :name="viewerName"
        :seed="viewerSeed"
        size="md"
      />
      <div class="min-w-0 flex-1">
        <Textarea
          v-model="newCommentContent"
          :placeholder="t('comment.placeholder')"
          :maxlength="commentByteLimit === undefined ? MAX_LENGTH : undefined"
          :disabled="isSubmitting"
          :rows="isCommentInputFocused || newCommentContent.length > 0 ? 3 : 1"
          class="min-h-[40px] resize-none border-none bg-transparent px-0 py-1.5 text-[15px] leading-[1.6] shadow-none transition-all focus-visible:ring-0"
          @focus="isCommentInputFocused = true"
          @blur="handleCommentInputBlur"
        />
        <div
          v-if="isCommentInputFocused || newCommentContent.length > 0"
          class="mt-2 flex items-center justify-between gap-2 border-t border-[var(--divider)] pt-2.5"
        >
          <span class="text-xs tabular-nums text-[var(--ink-tertiary)]">
            {{ commentLength }} / {{ commentLimit }}
          </span>
          <div class="flex items-center gap-2">
            <Button
              v-if="newCommentContent.length > 0"
              variant="ghost"
              size="sm"
              class="h-8 rounded-full"
              :disabled="isSubmitting"
              @click="newCommentContent = ''"
            >
              {{ t('common.cancel') }}
            </Button>
            <AppSendButton
              size="sm"
              class="h-8 rounded-full px-4 font-semibold"
              :disabled="isSubmitting || !newCommentContent.trim() || commentLength > commentLimit"
              @click="handleSubmitTweetReply"
            >
              {{ isSubmitting ? t('comment.submitting') : t('comment.submit') }}
            </AppSendButton>
          </div>
        </div>
      </div>
    </div>

    <!-- 评论区标题与总条数统计 -->
    <div v-if="showHeader" class="flex items-center justify-between px-1 pt-2 text-[13px] font-semibold text-muted-foreground">
      <span>{{ t('comment.title') }}</span>
      <span v-if="comments.length > 0" class="tabular-nums text-[var(--ink-tertiary)]">{{ comments.length }}</span>
    </div>

    <div v-if="nestedComments.length > 0" class="space-y-2.5">
      <CommentCard
        v-for="comment in nestedComments"
        :key="comment.id"
        :comment="comment"
        :level="0"
        :enable-delete="enableDelete"
        :allow-reply="allowComment"
        :pending-like-ids="pendingLikeIds"
        :submit-reply="submitReply"
        @like-comment="handleLikeComment"
        @submit-reply="handleSubmitReply"
        @delete-comment="handleDeleteComment"
      />
    </div>
    <AppEmptyState
      v-else
      :title="t('comment.emptyTitle')"
      :description="t('comment.emptyDescription')"
      compact
    />
  </div>
</template>
