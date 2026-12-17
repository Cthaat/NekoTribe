<!--
  B31 长串帖子（Thread）创建与查看弹窗：
  - `mode="create"`：支持分段编写多条串贴、设置统一可见性，并按 Unicode 码点数（`Array.from`）校验每条字数上限与总条数上限。
  - `mode="view"`：按 `postId` 异步拉取完整串贴列表展示；通过 `AbortController` 避免快速切换/关闭弹窗时的过期数据竞态。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertCircle,
  Loader2,
  Plus,
  Send,
  Sparkles,
  Trash2
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import {
  v2B31CreatePostThread,
  v2B31GetPostThread
} from '@/api/v2/b31-client';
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
import {
  B31_MAX_POST_CONTENT_CHARS,
  B31_MAX_THREAD_POSTS,
  B31_POST_VISIBILITIES,
  classifyB31Error,
  type B31PostThreadResult,
  type B31PostVisibility
} from '@/utils/b31-client';

const props = defineProps<{
  open: boolean;
  mode: 'create' | 'view';
  postId?: number | null;
}>();

const emit = defineEmits<{
  (e: 'update:open', open: boolean): void;
  (e: 'created', result: B31PostThreadResult): void;
}>();

const { t } = useAppLocale();

// 创建模式草稿状态：至少保留 1 个分节槽位
const draftItems = ref<string[]>(['']);
const visibility = ref<B31PostVisibility>('public');
const submitting = ref(false);

// 查看模式异步状态与结果缓存
const loadingView = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);
const viewedThread = ref<B31PostThreadResult | null>(null);

// 用于取消进行中的串贴详情查询，防止关闭弹窗或切换 postId 后回写旧数据
let controller: AbortController | null = null;

/** 终止在途的串贴加载请求并清空控制器引用。 */
function cancelActive(): void {
  controller?.abort();
  controller = null;
}

onBeforeUnmount(cancelActive);

// 校验所有串贴分节均非空白，且使用 Array.from 准确统计 Unicode 字符数（兼容 emoji/代理对）
const canSubmitCreate = computed(
  () =>
    !submitting.value &&
    draftItems.value.length >= 1 &&
    draftItems.value.length <= B31_MAX_THREAD_POSTS &&
    draftItems.value.every(
      item =>
        item.trim().length > 0 &&
        Array.from(item).length <= B31_MAX_POST_CONTENT_CHARS
    )
);

// 弹窗开关、模式或目标 postId 变更时重置错误态；仅在查看模式打开且存在 postId 时触发拉取
watch(
  () => [props.open, props.mode, props.postId] as const,
  ([isOpen, mode, postId]) => {
    cancelActive();
    errorMessage.value = null;
    unavailable.value = false;
    if (!isOpen) return;
    if (mode === 'view' && postId) {
      void loadThread(postId);
    }
  },
  { immediate: true }
);

/** 根据根/子帖子 ID 拉取完整串贴内容，支持请求中止与 B31 错误分级提示。 */
async function loadThread(postId: number): Promise<void> {
  cancelActive();
  const next = new AbortController();
  controller = next;
  loadingView.value = true;
  viewedThread.value = null;
  errorMessage.value = null;
  unavailable.value = false;

  try {
    viewedThread.value = await v2B31GetPostThread(postId, {
      signal: next.signal
    });
  } catch (err) {
    if (next.signal.aborted) return;
    const kind = classifyB31Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b31.common.unavailable');
    } else {
      errorMessage.value = t('b31.thread.loadFailed');
    }
  } finally {
    if (controller === next) controller = null;
    loadingView.value = false;
  }
}

/** 在未达串贴分节上限时追加一条空白分节。 */
function addSlot(): void {
  if (draftItems.value.length >= B31_MAX_THREAD_POSTS) return;
  draftItems.value = [...draftItems.value, ''];
}

/** 删除指定索引的分节，并保证至少保留 1 条分节输入框。 */
function removeSlot(index: number): void {
  if (draftItems.value.length <= 1) return;
  draftItems.value = draftItems.value.filter((_, idx) => idx !== index);
}

/** 提交新建串贴，成功后清空草稿、向上抛送 `created` 事件并关闭弹窗。 */
async function submitCreate(): Promise<void> {
  if (!canSubmitCreate.value) return;
  submitting.value = true;
  try {
    const created = await v2B31CreatePostThread({
      items: draftItems.value,
      visibility: visibility.value
    });
    draftItems.value = [''];
    emit('created', created);
    emit('update:open', false);
    toast.success(t('b31.thread.created'));
  } catch (err) {
    const kind = classifyB31Error(err);
    toast.error(
      kind === 'validation'
        ? t('b31.thread.validationError')
        : t('b31.thread.createFailed')
    );
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="flex max-h-[85vh] flex-col overflow-hidden p-0 sm:max-w-xl">
      <DialogHeader class="border-b border-border/60 px-5 pt-5 pb-4">
        <DialogTitle class="flex items-center gap-2">
          <Sparkles class="h-4 w-4 text-primary" />
          {{
            mode === 'create'
              ? t('b31.thread.composeTitle')
              : t('b31.thread.viewTitle')
          }}
        </DialogTitle>
        <DialogDescription>
          {{
            mode === 'create'
              ? t('b31.thread.composeDescription', { max: B31_MAX_THREAD_POSTS })
              : t('b31.thread.viewDescription')
          }}
        </DialogDescription>
      </DialogHeader>

      <ScrollArea class="min-h-0 flex-1 px-5 py-4">
        <template v-if="mode === 'create'">
          <div class="space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="inline-flex rounded-full bg-secondary/70 p-0.5">
                <button
                  v-for="vis in B31_POST_VISIBILITIES"
                  :key="vis"
                  type="button"
                  class="rounded-full px-3 py-1 text-xs font-medium"
                  :class="visibility === vis ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground'"
                  @click="visibility = vis"
                >
                  {{ t(`b31.thread.visibility.${vis}`) }}
                </button>
              </div>
              <Button
                size="sm"
                variant="outline"
                :disabled="draftItems.length >= B31_MAX_THREAD_POSTS"
                @click="addSlot"
              >
                <Plus class="mr-1 h-3.5 w-3.5" />
                {{ t('b31.thread.addPost') }} ({{ draftItems.length }}/{{ B31_MAX_THREAD_POSTS }})
              </Button>
            </div>

            <LiquidGlassSurface
              v-for="(_, index) in draftItems"
              :key="index"
              preset="popover"
              class="space-y-2 rounded-2xl p-3"
            >
              <div class="flex items-center justify-between text-xs text-muted-foreground">
                <span>#{{ index + 1 }}</span>
                <div class="flex items-center gap-2">
                  <span class="tabular-nums">
                    {{ Array.from(draftItems[index] ?? '').length }} / {{ B31_MAX_POST_CONTENT_CHARS }}
                  </span>
                  <Button
                    v-if="draftItems.length > 1"
                    size="icon"
                    variant="ghost"
                    class="h-6 w-6"
                    :aria-label="t('common.delete')"
                    @click="removeSlot(index)"
                  >
                    <Trash2 class="h-3.5 w-3.5 text-destructive" />
                  </Button>
                </div>
              </div>
              <Textarea
                v-model="draftItems[index]"
                rows="3"
                :placeholder="t('b31.thread.itemPlaceholder', { index: index + 1 })"
              />
            </LiquidGlassSurface>
          </div>
        </template>

        <template v-else>
          <div v-if="loadingView" class="flex justify-center py-8">
            <Loader2 class="h-5 w-5 animate-spin text-muted-foreground" />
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
          <div v-else-if="viewedThread" class="space-y-2.5">
            <LiquidGlassSurface
              v-for="post in viewedThread.posts"
              :key="post.id"
              preset="island"
              class="rounded-2xl p-3.5"
            >
              <div class="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                <span>#{{ post.threadPosition }} / {{ viewedThread.posts.length }}</span>
                <span>{{ post.visibility }}</span>
              </div>
              <p class="whitespace-pre-wrap text-sm">{{ post.content }}</p>
            </LiquidGlassSurface>
          </div>
        </template>
      </ScrollArea>

      <!-- 弹窗底部提交栏：仅在创建模式展示 -->
      <div
        v-if="mode === 'create'"
        class="flex justify-end border-t border-border/60 px-5 py-3"
      >
        <Button :disabled="!canSubmitCreate" @click="submitCreate">
          <Loader2 v-if="submitting" class="mr-1.5 h-4 w-4 animate-spin" />
          <Send v-else class="mr-1.5 h-4 w-4" />
          {{ t('b31.thread.publish') }}
        </Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
