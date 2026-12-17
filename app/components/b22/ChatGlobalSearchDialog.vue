<!--
  B22 全局聊天消息搜索弹窗（ChatGlobalSearchDialog）：
  支持按关键词（受 UTF-8 字节上限约束）、会话范围（全部/频道/私聊）、发送者 ID 及起止时间筛选检索历史消息，
  使用 `(before_at, before_kind, before_id)` 复合游标翻页，点击命中项后向上 emit `select-hit` 交由聊天页定位跳转。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertCircle,
  Hash,
  Loader2,
  MessageSquare,
  Search
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { v2SearchChatMessagesGlobal } from '@/api/v2/b22-chat-discovery';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  B22_SEARCH_QUERY_MAX_BYTES,
  B22_SEARCH_SCOPES,
  classifyB22Error,
  utf8ByteLength,
  type B22ChatGlobalSearchCursor,
  type B22ChatGlobalSearchHit,
  type B22ChatSearchScope
} from '@/utils/b22-chat-discovery';

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:open', open: boolean): void;
  (e: 'select-hit', hit: B22ChatGlobalSearchHit): void;
}>();

const { t, locale } = useAppLocale();

const query = ref('');
const scope = ref<B22ChatSearchScope>('all');
const senderIdInput = ref('');
const startAtInput = ref('');
const endAtInput = ref('');
const hits = ref<B22ChatGlobalSearchHit[]>([]);
const nextCursor = ref<B22ChatGlobalSearchCursor | null>(null);
const hasNext = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const hasSearched = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

let activeController: AbortController | null = null;

// 按 UTF-8 字节长度校验关键词，与后端 B22 检索字节上限保持一致
const trimmedQuery = computed(() => query.value.trim());
const queryBytes = computed(() => utf8ByteLength(trimmedQuery.value));
const isQueryTooLong = computed(() => queryBytes.value > B22_SEARCH_QUERY_MAX_BYTES);

/** 中止在途搜索请求，防止新旧查询竞态覆盖 */
function cancelActiveRequest(): void {
  activeController?.abort();
  activeController = null;
}

onBeforeUnmount(cancelActiveRequest);

// 关闭弹窗时主动中断未完成的搜索请求
watch(
  () => props.open,
  isOpen => {
    if (!isOpen) cancelActiveRequest();
  }
);

/** 解析可选的发送者正整数 ID，输入非法时抛出校验异常由调用方统一提示 */
function parseOptionalSenderId(): number | undefined {
  const raw = senderIdInput.value.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('B22_INVALID_SENDER_ID');
  }
  return parsed;
}

/** 将本地 datetime-local 输入转为 ISO-8601 字符串，格式非法时抛出校验异常 */
function toOptionalIso(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new Error('B22_INVALID_DATE_RANGE');
  }
  return new Date(ms).toISOString();
}

/**
 * 执行全局消息检索：`loadMore = false` 重新查询，`loadMore = true` 携带上次复合游标追加下一页。
 * 发起网络请求前先在本地完成关键词长度、发送者 ID 与时间区间（start < end）合法性校验。
 */
async function runSearch(loadMore = false): Promise<void> {
  if (!trimmedQuery.value) {
    errorMessage.value = t('b22.search.validationEmpty');
    return;
  }
  if (isQueryTooLong.value) {
    errorMessage.value = t('b22.search.validationTooLong');
    return;
  }

  let senderId: number | undefined;
  let startAt: string | undefined;
  let endAt: string | undefined;
  try {
    senderId = parseOptionalSenderId();
    startAt = toOptionalIso(startAtInput.value);
    endAt = toOptionalIso(endAtInput.value);
    // 开始时间必须严格早于结束时间
    if (startAt && endAt && Date.parse(startAt) >= Date.parse(endAt)) {
      throw new Error('B22_INVALID_DATE_RANGE');
    }
  } catch {
    errorMessage.value = t('b22.search.validationFilter');
    return;
  }

  cancelActiveRequest();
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
    const result = await v2SearchChatMessagesGlobal(
      {
        q: trimmedQuery.value,
        scope: scope.value,
        sender_id: senderId,
        start_at: startAt,
        end_at: endAt,
        limit: 20,
        ...(cursor
          ? {
              before_at: cursor.before_at,
              before_kind: cursor.before_kind,
              before_id: cursor.before_id
            }
          : {})
      },
      { signal: controller.signal }
    );
    if (controller.signal.aborted) return;
    hits.value = loadMore ? [...hits.value, ...result.items] : result.items;
    nextCursor.value = result.meta.next_before;
    hasNext.value = result.meta.has_next;
    hasSearched.value = true;
  } catch (err) {
    if (controller.signal.aborted) return;
    // 区分服务不可用、参数校验失败与一般网络/服务端错误
    const kind = classifyB22Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b22.common.unavailable');
    } else if (kind === 'validation') {
      errorMessage.value = t('b22.search.validationFilter');
    } else {
      errorMessage.value = t('b22.search.loadFailed');
      toast.error(errorMessage.value);
    }
  } finally {
    if (activeController === controller) activeController = null;
    loading.value = false;
    loadingMore.value = false;
  }
}

/** 按当前语言环境格式化命中消息创建时间 */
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
    <DialogContent class="flex max-h-[85vh] flex-col overflow-hidden p-0 sm:max-w-2xl">
      <DialogHeader class="border-b border-border/60 px-5 pt-5 pb-4">
        <DialogTitle class="flex items-center gap-2">
          <Search class="h-4 w-4 text-primary" />
          {{ t('b22.search.title') }}
        </DialogTitle>
        <DialogDescription>
          {{ t('b22.search.description') }}
        </DialogDescription>
      </DialogHeader>

      <!-- 搜索输入与多维筛选条件面板（范围、字节计数、发送者 ID 与起止时间） -->
      <div class="px-5 pt-4">
        <LiquidGlassSurface preset="popover" class="space-y-3 rounded-2xl p-3.5">
          <form class="flex items-center gap-2" @submit.prevent="runSearch(false)">
            <div class="relative flex-1">
              <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                v-model="query"
                class="pl-9"
                :placeholder="t('b22.search.placeholder')"
              />
            </div>
            <Button type="submit" :disabled="loading || !trimmedQuery || isQueryTooLong">
              <Loader2 v-if="loading" class="mr-1.5 h-4 w-4 animate-spin" />
              {{ t('b22.search.submit') }}
            </Button>
          </form>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="inline-flex rounded-full bg-secondary/70 p-0.5">
              <button
                v-for="item in B22_SEARCH_SCOPES"
                :key="item"
                type="button"
                class="rounded-full px-3 py-1 text-xs font-medium transition-colors"
                :class="
                  scope === item
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                "
                @click="scope = item"
              >
                {{ t(`b22.search.scopes.${item}`) }}
              </button>
            </div>
            <span
              class="text-[11px] tabular-nums"
              :class="isQueryTooLong ? 'text-destructive' : 'text-muted-foreground'"
            >
              {{ queryBytes }} / {{ B22_SEARCH_QUERY_MAX_BYTES }} B
            </span>
          </div>

          <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Input
              v-model="senderIdInput"
              inputmode="numeric"
              :placeholder="t('b22.search.senderIdPlaceholder')"
              class="h-8 text-xs"
            />
            <Input
              v-model="startAtInput"
              type="datetime-local"
              :aria-label="t('b22.search.startAtLabel')"
              class="h-8 text-xs"
            />
            <Input
              v-model="endAtInput"
              type="datetime-local"
              :aria-label="t('b22.search.endAtLabel')"
              class="h-8 text-xs"
            />
          </div>
        </LiquidGlassSurface>
      </div>

      <!-- 检索结果滚动区：按错误/加载/空结果/初始提示/命中列表互斥展示 -->
      <ScrollArea class="min-h-0 flex-1 px-5 py-4">
        <div
          v-if="errorMessage"
          class="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/40 p-3.5 text-sm"
          :class="unavailable ? 'text-muted-foreground' : 'text-destructive'"
          role="alert"
        >
          <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
          <span>{{ errorMessage }}</span>
        </div>

        <div
          v-else-if="loading && hits.length === 0"
          class="flex items-center justify-center py-10 text-muted-foreground"
        >
          <Loader2 class="h-5 w-5 animate-spin" />
        </div>

        <div
          v-else-if="hasSearched && hits.length === 0"
          class="py-10 text-center text-sm text-muted-foreground"
        >
          {{ t('b22.search.empty') }}
        </div>

        <div
          v-else-if="!hasSearched"
          class="py-10 text-center text-sm text-muted-foreground"
        >
          {{ t('b22.search.initialHint') }}
        </div>

        <div v-else class="space-y-2.5">
          <button
            v-for="hit in hits"
            :key="`${hit.kind}-${hit.message_id}`"
            type="button"
            class="w-full rounded-xl border border-border/60 bg-card/70 p-3 text-left transition hover:border-primary/40 hover:bg-accent/40"
            @click="emit('select-hit', hit)"
          >
            <div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span class="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Hash v-if="hit.kind === 'channel'" class="h-3.5 w-3.5 text-primary" />
                <MessageSquare v-else class="h-3.5 w-3.5 text-primary" />
                {{
                  hit.kind === 'channel'
                    ? t('b22.search.hitChannel', { id: hit.channel_id ?? '' })
                    : t('b22.search.hitDirect', { id: hit.conversation_id ?? '' })
                }}
                · #{{ hit.sender_id }}
              </span>
              <span class="tabular-nums">{{ formatTimestamp(hit.created_at) }}</span>
            </div>
            <p class="mt-1.5 line-clamp-2 text-sm text-foreground">
              {{ hit.content || t('b22.search.nonTextHit') }}
            </p>
          </button>

          <div v-if="hasNext" class="pt-2 text-center">
            <Button
              size="sm"
              variant="outline"
              :disabled="loadingMore"
              @click="runSearch(true)"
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
