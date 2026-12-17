<!--
  B21 帖子编辑历史版本弹窗（PostRevisionsDialog）：
  按 `beforeRevisionNo` 游标逆序分页拉取指定帖子（`postId`）的历史归档版本，展示纯文本正文及可折叠 Markdown 源码；
  通过 `AbortController` 与 `authQueueFor` 修订号防御账号切换、帖子切换及关闭弹窗引起的过期回写，并在翻页时按版本号去重。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { History, Loader2 } from 'lucide-vue-next';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog';
import { authQueueFor } from '@/services/auth-request-queue';
import {
  isB21UnavailableError,
  readB21ApiErrorCode,
  v2ListPostRevisions,
  type V2PostRevision
} from '@/api/v2/b21-bookmarks-revisions';

const props = defineProps<{ postId: number }>();
const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);

const open = ref(false);
const revisions = shallowRef<V2PostRevision[]>([]);
const loading = ref(false);
const loadingMore = ref(false);
const hasNext = ref(false);
const nextBeforeRevisionNo = ref<number | null>(null);
const errorMessage = ref<string | null>(null);

let currentController: AbortController | undefined;
let stopAuth: (() => void) | undefined;

/** 中止在途分页请求并清空全部修订记录与游标状态 */
function clear(): void {
  currentController?.abort();
  currentController = undefined;
  revisions.value = [];
  loading.value = false;
  loadingMore.value = false;
  hasNext.value = false;
  nextBeforeRevisionNo.value = null;
  errorMessage.value = null;
}

/** 将归档 ISO 时间戳格式化为本地可读时间，解析失败时原样回退 */
function formatArchivedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

/**
 * 加载帖子修订历史：`reset = true` 从最新版本重拉并中止旧请求；
 * `reset = false` 携带 `nextBeforeRevisionNo` 游标加载更早版本并按 `revision_no` 去重追加。
 */
async function loadRevisions(reset = true): Promise<void> {
  if (!open.value || auth.isIdentityChanging) return;
  if (!reset && (loadingMore.value || !hasNext.value || nextBeforeRevisionNo.value === null)) {
    return;
  }

  if (reset) {
    currentController?.abort();
  }
  const controller = new AbortController();
  currentController = controller;
  const revision = auth.revision;
  const postId = props.postId;
  const beforeRevisionNo = reset ? undefined : (nextBeforeRevisionNo.value ?? undefined);
  // 校验响应到达时仍归属当前控制器、弹窗打开态、同一身份及同一帖子
  const valid = () =>
    currentController === controller &&
    open.value &&
    revision === auth.revision &&
    postId === props.postId &&
    !controller.signal.aborted;

  if (reset) {
    revisions.value = [];
    hasNext.value = false;
    nextBeforeRevisionNo.value = null;
    loading.value = true;
  } else {
    loadingMore.value = true;
  }
  errorMessage.value = null;

  try {
    const page = await app.runWithContext(() =>
      v2ListPostRevisions(postId, {
        beforeRevisionNo,
        signal: controller.signal
      })
    );
    if (!valid()) return;
    if (reset) {
      revisions.value = page.items;
    } else {
      // 按 revision_no 去重，避免分页期间发生新编辑导致边界版本重复出现
      const seen = new Set(revisions.value.map(item => item.revision_no));
      revisions.value = [
        ...revisions.value,
        ...page.items.filter(item => !seen.has(item.revision_no))
      ];
    }
    hasNext.value = page.hasNext;
    nextBeforeRevisionNo.value = page.nextBeforeRevisionNo;
  } catch (error) {
    if (!valid()) return;
    // 区分 404（帖子/历史不存在）与 503（功能暂不可用）给出精准提示
    const { statusCode, code } = readB21ApiErrorCode(error);
    if (statusCode === 404 || code === 40401) {
      errorMessage.value = t('b21.revisions.notFound');
    } else if (statusCode === 503 || code === 50301 || isB21UnavailableError(error)) {
      errorMessage.value = t('b21.revisions.unavailable');
    } else {
      errorMessage.value = error instanceof Error ? error.message : t('b21.revisions.loadFailed');
    }
  } finally {
    if (valid()) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

// 同步监听弹窗开关：打开即从头拉取，关闭即中止并清理
watch(
  open,
  value => {
    if (value) void loadRevisions(true);
    else clear();
  },
  { flush: 'sync' }
);

// 打开态下切换 postId 时重置并重新拉取目标帖子的版本历史
watch(
  () => props.postId,
  () => {
    if (open.value) void loadRevisions(true);
  }
);

// 身份切换时立即关闭弹窗并清空数据，防止跨账号泄露受限帖子历史
onMounted(() => {
  stopAuth = auth.subscribe(() => {
    open.value = false;
    clear();
  });
});

onBeforeUnmount(() => {
  stopAuth?.();
  clear();
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child>
      <slot name="trigger">
        <button
          type="button"
          class="pressable inline-flex items-center gap-1.5 rounded-xl bg-secondary px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
        >
          <History class="size-3.5" />
          <span>{{ t('b21.revisions.button') }}</span>
        </button>
      </slot>
    </DialogTrigger>

    <DialogContent class="max-h-[82vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ t('b21.revisions.title') }}</DialogTitle>
        <DialogDescription>{{ t('b21.revisions.description') }}</DialogDescription>
      </DialogHeader>

      <div v-if="loading" class="flex items-center gap-2 py-4 text-xs text-muted-foreground" role="status">
        <Loader2 class="size-4 animate-spin" />
        <span>{{ t('common.loading') }}</span>
      </div>

      <div v-else-if="errorMessage && revisions.length === 0" class="grid gap-2 py-2" role="status">
        <p class="text-xs text-muted-foreground">{{ errorMessage }}</p>
        <Button variant="outline" size="sm" class="w-fit" @click="loadRevisions(true)">
          {{ t('common.retry') }}
        </Button>
      </div>

      <p v-else-if="!revisions.length" class="py-4 text-xs text-muted-foreground">
        {{ t('b21.revisions.empty') }}
      </p>

      <div v-else class="grid gap-2.5">
        <LiquidGlassSurface
          v-for="item in revisions"
          :key="item.revision_no"
          preset="island"
          class="grid gap-2 rounded-2xl p-3.5"
        >
          <div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span class="font-semibold text-primary tabular-nums">
              #{{ item.revision_no }}
            </span>
            <time :datetime="item.archived_at" class="tabular-nums">
              {{ formatArchivedAt(item.archived_at) }}
            </time>
          </div>

          <p v-if="item.content !== null" class="whitespace-pre-wrap break-words text-sm text-foreground">
            {{ item.content }}
          </p>
          <p v-else class="text-xs italic text-muted-foreground">
            {{ t('b21.revisions.noText') }}
          </p>

          <details v-if="item.markdown !== null" class="rounded-xl border border-border/50 bg-background/50 p-2.5 text-xs">
            <summary class="cursor-pointer font-medium text-muted-foreground">
              {{ t('b21.revisions.markdownLabel') }}
            </summary>
            <pre class="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] text-foreground">{{ item.markdown }}</pre>
          </details>
        </LiquidGlassSurface>

        <p v-if="errorMessage" role="alert" class="text-xs text-destructive">
          {{ errorMessage }}
        </p>

        <Button
          v-if="hasNext"
          variant="outline"
          size="sm"
          class="mx-auto rounded-full"
          :disabled="loadingMore"
          @click="loadRevisions(false)"
        >
          <Loader2 v-if="loadingMore" class="size-3.5 animate-spin" />
          <span>{{ t('b21.revisions.loadOlder') }}</span>
        </Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
