<!--
  B22 个人通话记录弹窗（CallHistoryDialog）：
  以 `(before_at, before_call_id)` 复合游标分页拉取当前用户的语音/视频通话历史，按方向与通话结果渲染图标与状态色，
  点击条目后向父级 emit `select-conversation` 切换至对应会话；关闭、重拉或卸载时自动中止在途请求并区分服务不可用与一般错误。
-->
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertCircle,
  Loader2,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Video
} from 'lucide-vue-next';
import { v2ListOwnCallHistory } from '@/api/v2/b22-chat-discovery';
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
import {
  classifyB22Error,
  type B22OwnCallHistoryCursor,
  type B22OwnCallHistoryEntry
} from '@/utils/b22-chat-discovery';

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:open', open: boolean): void;
  (e: 'select-conversation', conversationId: number): void;
}>();

const { t, locale } = useAppLocale();

const entries = ref<B22OwnCallHistoryEntry[]>([]);
const nextCursor = ref<B22OwnCallHistoryCursor | null>(null);
const hasNext = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

let activeController: AbortController | null = null;

/** 中止当前在途的通话记录拉取请求，避免关闭弹窗或并发翻页造成过期回写 */
function cancelActive(): void {
  activeController?.abort();
  activeController = null;
}

onBeforeUnmount(cancelActive);

// 弹窗打开时从第一页刷新通话历史，关闭时中止尚未返回的请求
watch(
  () => props.open,
  isOpen => {
    cancelActive();
    if (!isOpen) return;
    void loadHistory(false);
  },
  { immediate: true }
);

/** 拉取通话记录：`loadMore = false` 重置列表，`loadMore = true` 携带上次复合游标追加下一页 */
async function loadHistory(loadMore = false): Promise<void> {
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
    const result = await v2ListOwnCallHistory(
      {
        limit: 20,
        ...(cursor
          ? {
              before_at: cursor.before_at,
              before_call_id: cursor.before_call_id
            }
          : {})
      },
      { signal: controller.signal }
    );
    if (controller.signal.aborted) return;
    entries.value = loadMore ? [...entries.value, ...result.items] : result.items;
    nextCursor.value = result.meta.next_before;
    hasNext.value = result.meta.has_next;
  } catch (err) {
    if (controller.signal.aborted) return;
    // 区分功能不可用（灰色降级提示）与普通加载异常（错误红字提示）
    const kind = classifyB22Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b22.common.unavailable');
    } else {
      errorMessage.value = t('b22.callHistory.loadFailed');
    }
  } finally {
    if (activeController === controller) activeController = null;
    loading.value = false;
    loadingMore.value = false;
  }
}

/** 按当前应用语言格式化通话发起时间，无效时间戳原样返回 */
function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale.value === 'zh' ? 'zh-CN' : 'en-US', {
    dateStyle: 'short',
    timeStyle: 'short'
  });
}

/** 根据通话结果返回对应的语义强调色类名 */
function outcomeTone(entry: B22OwnCallHistoryEntry): string {
  if (entry.outcome === 'completed') return 'text-emerald-600 dark:text-emerald-400';
  if (entry.outcome === 'missed' || entry.outcome === 'declined') {
    return 'text-rose-600 dark:text-rose-400';
  }
  return 'text-muted-foreground';
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="flex max-h-[85vh] flex-col overflow-hidden p-0 sm:max-w-lg">
      <DialogHeader class="border-b border-border/60 px-5 pt-5 pb-4">
        <DialogTitle>{{ t('b22.callHistory.title') }}</DialogTitle>
        <DialogDescription>
          {{ t('b22.callHistory.description') }}
        </DialogDescription>
      </DialogHeader>

      <ScrollArea class="min-h-0 flex-1 px-5 py-4">
        <div
          v-if="loading && entries.length === 0"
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

        <div
          v-else-if="entries.length === 0"
          class="py-10 text-center text-sm text-muted-foreground"
        >
          {{ t('b22.callHistory.empty') }}
        </div>

        <div v-else class="space-y-2.5">
          <LiquidGlassSurface
            v-for="entry in entries"
            :key="entry.call_id"
            preset="island"
            class="rounded-2xl p-3"
          >
            <button
              type="button"
              class="flex w-full items-center justify-between gap-3 text-left"
              @click="emit('select-conversation', entry.conversation_id)"
            >
              <div class="flex min-w-0 items-center gap-3">
                <span
                  class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-secondary/80 text-foreground"
                >
                  <PhoneMissed
                    v-if="entry.outcome === 'missed' || entry.outcome === 'declined'"
                    class="h-4 w-4 text-rose-500"
                  />
                  <Video v-else-if="entry.mode === 'video'" class="h-4 w-4 text-primary" />
                  <PhoneIncoming
                    v-else-if="entry.direction === 'incoming'"
                    class="h-4 w-4 text-emerald-500"
                  />
                  <PhoneOutgoing v-else class="h-4 w-4 text-primary" />
                </span>
                <div class="min-w-0">
                  <div class="truncate text-sm font-medium text-foreground">
                    {{ t('b22.callHistory.peerLabel', { id: entry.peer_id }) }}
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 text-xs">
                    <span class="text-muted-foreground">
                      {{ t(`b22.callHistory.direction.${entry.direction}`) }}
                    </span>
                    <span class="text-muted-foreground">·</span>
                    <span class="text-muted-foreground">
                      {{ t(`b22.callHistory.mode.${entry.mode}`) }}
                    </span>
                    <span class="text-muted-foreground">·</span>
                    <span :class="outcomeTone(entry)">
                      {{ t(`b22.callHistory.outcome.${entry.outcome}`) }}
                    </span>
                  </div>
                </div>
              </div>
              <span class="shrink-0 text-xs tabular-nums text-muted-foreground">
                {{ formatTimestamp(entry.invited_at) }}
              </span>
            </button>
          </LiquidGlassSurface>

          <div v-if="hasNext" class="pt-2 text-center">
            <Button
              size="sm"
              variant="outline"
              :disabled="loadingMore"
              @click="loadHistory(true)"
            >
              <Loader2 v-if="loadingMore" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
              {{ t('b22.common.loadMore') }}
            </Button>
          </div>
        </div>
      </ScrollArea>
    </DialogContent>
  </Dialog>
</template>
