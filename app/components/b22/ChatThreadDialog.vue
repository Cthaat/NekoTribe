<!--
  B22 频道消息串（Thread）弹窗（ChatThreadDialog）：
  根据 `channelId` 与 `rootMessageId` 拉取根消息及 `(before_at, before_id)` 游标分页的子回复列表，
  在具备发言权限且服务可用时支持就地提交回复并向上 emit `replied` 同步外层消息串计数；
  弹窗关闭或切换目标根消息时立即中止在途请求并清空旧上下文防止串台。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertCircle,
  Loader2,
  MessagesSquare,
  Send
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import {
  v2CreateChannelThreadReply,
  v2ListChannelMessageThread
} from '@/api/v2/b22-chat-discovery';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Textarea } from '@/components/ui/textarea';
import type { V2ChatMessage } from '@/types/v2';
import {
  classifyB22Error,
  type B22ChatThreadCursor
} from '@/utils/b22-chat-discovery';

const props = defineProps<{
  open: boolean;
  channelId: number | null;
  rootMessageId: number | null;
  canSend?: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:open', open: boolean): void;
  (e: 'replied', created: V2ChatMessage): void;
}>();

const { t, locale } = useAppLocale();

const rootMessage = ref<V2ChatMessage | null>(null);
const replies = ref<V2ChatMessage[]>([]);
const nextCursor = ref<B22ChatThreadCursor | null>(null);
const hasNext = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const sending = ref(false);
const replyDraft = ref('');
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

let activeController: AbortController | null = null;

/** 中止在途的消息串拉取请求 */
function cancelActive(): void {
  activeController?.abort();
  activeController = null;
}

onBeforeUnmount(cancelActive);

// 综合校验发言权限、非发送态、服务可用性、非空内容及有效目标 ID
const canSubmit = computed(
  () =>
    props.canSend !== false &&
    !sending.value &&
    !unavailable.value &&
    replyDraft.value.trim().length > 0 &&
    props.channelId !== null &&
    props.rootMessageId !== null
);

// 监听打开态与目标消息标识：关闭或目标不完整时清空上下文，有效打开时立即加载第一页
watch(
  () => [props.open, props.channelId, props.rootMessageId] as const,
  ([isOpen, channelId, rootId]) => {
    cancelActive();
    if (!isOpen || !channelId || !rootId) {
      rootMessage.value = null;
      replies.value = [];
      nextCursor.value = null;
      hasNext.value = false;
      errorMessage.value = null;
      unavailable.value = false;
      return;
    }
    void loadThread(false);
  },
  { immediate: true }
);

/** 加载频道消息串：`loadMore = false` 重新加载根消息与首批回复，`loadMore = true` 游标追加更早回复 */
async function loadThread(loadMore = false): Promise<void> {
  if (!props.channelId || !props.rootMessageId) return;
  cancelActive();
  const controller = new AbortController();
  activeController = controller;
  errorMessage.value = null;
  unavailable.value = false;
  if (loadMore) {
    loadingMore.value = true;
  } else {
    loading.value = true;
  }

  try {
    const cursor = loadMore ? nextCursor.value : null;
    const result = await v2ListChannelMessageThread(
      props.channelId,
      props.rootMessageId,
      {
        limit: 20,
        ...(cursor
          ? { before_at: cursor.before_at, before_id: cursor.before_id }
          : {})
      },
      { signal: controller.signal }
    );
    if (controller.signal.aborted) return;
    rootMessage.value = result.root;
    replies.value = loadMore
      ? [...replies.value, ...result.replies]
      : result.replies;
    nextCursor.value = result.meta.next_before;
    hasNext.value = result.meta.has_next;
  } catch (err) {
    if (controller.signal.aborted) return;
    // 按错误类别区分服务不可用、无权访问与通用加载失败
    const kind = classifyB22Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b22.common.unavailable');
    } else if (kind === 'forbidden') {
      errorMessage.value = t('b22.common.forbidden');
    } else {
      errorMessage.value = t('b22.thread.loadFailed');
    }
  } finally {
    if (activeController === controller) activeController = null;
    loading.value = false;
    loadingMore.value = false;
  }
}

/** 提交新的消息串回复，成功后追加至本地回复列表、清空输入框并通知外层同步计数 */
async function handleSendReply(): Promise<void> {
  if (!canSubmit.value || !props.channelId || !props.rootMessageId) return;
  sending.value = true;
  try {
    const created = await v2CreateChannelThreadReply(
      props.channelId,
      props.rootMessageId,
      { content: replyDraft.value }
    );
    replies.value = [...replies.value, created];
    replyDraft.value = '';
    emit('replied', created);
    toast.success(t('b22.thread.replySent'));
  } catch (err) {
    const kind = classifyB22Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b22.common.unavailable');
    } else {
      toast.error(t('b22.thread.replyFailed'));
    }
  } finally {
    sending.value = false;
  }
}

/** 优先展示作者昵称，空白时回退用户名 */
function authorLabel(msg: V2ChatMessage): string {
  return msg.author.display_name?.trim() || msg.author.username;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale.value === 'zh' ? 'zh-CN' : 'en-US', {
    dateStyle: 'short',
    timeStyle: 'short'
  });
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="flex max-h-[85vh] flex-col overflow-hidden p-0 sm:max-w-xl">
      <DialogHeader class="border-b border-border/60 px-5 pt-5 pb-4">
        <DialogTitle class="flex items-center gap-2">
          <MessagesSquare class="h-4 w-4 text-primary" />
          {{ t('b22.thread.title') }}
        </DialogTitle>
        <DialogDescription>
          {{ t('b22.thread.description') }}
        </DialogDescription>
      </DialogHeader>

      <ScrollArea class="min-h-0 flex-1 px-5 py-4">
        <div
          v-if="loading && !rootMessage"
          class="flex items-center justify-center py-10 text-muted-foreground"
        >
          <Loader2 class="h-5 w-5 animate-spin" />
        </div>

        <div
          v-else-if="errorMessage"
          class="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/40 p-3.5 text-sm"
          :class="unavailable ? 'text-muted-foreground' : 'text-destructive'"
          role="alert"
        >
          <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
          <span>{{ errorMessage }}</span>
        </div>

        <div v-else-if="rootMessage" class="space-y-4">
          <LiquidGlassSurface preset="island" class="rounded-2xl p-4">
            <div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span class="font-semibold text-foreground">{{ authorLabel(rootMessage) }}</span>
              <span class="tabular-nums">{{ formatTimestamp(rootMessage.created_at) }}</span>
            </div>
            <p class="mt-1.5 whitespace-pre-wrap text-sm text-foreground">
              {{ rootMessage.content }}
            </p>
          </LiquidGlassSurface>

          <div class="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{{ t('b22.thread.repliesHeading', { count: replies.length }) }}</span>
            <Button
              v-if="hasNext"
              size="sm"
              variant="ghost"
              :disabled="loadingMore"
              @click="loadThread(true)"
            >
              <Loader2 v-if="loadingMore" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
              {{ t('b22.common.loadMore') }}
            </Button>
          </div>

          <div v-if="replies.length === 0" class="py-4 text-center text-sm text-muted-foreground">
            {{ t('b22.thread.emptyReplies') }}
          </div>

          <div v-else class="space-y-2.5">
            <div
              v-for="reply in replies"
              :key="reply.message_id"
              class="rounded-xl border border-border/60 bg-card/70 p-3"
            >
              <div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span class="font-medium text-foreground">{{ authorLabel(reply) }}</span>
                <span class="tabular-nums">{{ formatTimestamp(reply.created_at) }}</span>
              </div>
              <p class="mt-1 whitespace-pre-wrap text-sm text-foreground">
                {{ reply.content }}
              </p>
            </div>
          </div>
        </div>
      </ScrollArea>

      <!-- 底部回复表单：仅在允许发言且 B22 服务可用时展示 -->
      <div
        v-if="canSend !== false && !unavailable"
        class="border-t border-border/60 px-5 py-3.5"
      >
        <form class="flex items-end gap-2" @submit.prevent="handleSendReply">
          <Textarea
            v-model="replyDraft"
            rows="2"
            class="min-h-[44px] flex-1 resize-none"
            :placeholder="t('b22.thread.replyPlaceholder')"
          />
          <Button type="submit" size="icon" :disabled="!canSubmit" :aria-label="t('b22.thread.sendReply')">
            <Loader2 v-if="sending" class="h-4 w-4 animate-spin" />
            <Send v-else class="h-4 w-4" />
          </Button>
        </form>
      </div>
    </DialogContent>
  </Dialog>
</template>
