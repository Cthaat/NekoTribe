<!--
  B23 频道 AI 摘要弹窗（AiChannelDigestDialog）：
  针对指定群聊频道（`channelId`）按可选消息条数窗口（10/20/30/50）调用 `v2AiDigestChannel` 生成讨论摘要与引用消息 ID 列表；
  通过 `AbortController` 在关闭弹窗、切换频道或修改条数时取消在途请求，并区分服务不可用、权限不足与一般异常。
-->
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { AlertCircle, Loader2, Sparkles } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { v2AiDigestChannel } from '@/api/v2/b23-ai-reading';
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
  classifyB23Error,
  type B23ChannelDigestResult
} from '@/utils/b23-ai-reading';

const props = defineProps<{
  open: boolean;
  channelId: number | null;
  channelName?: string;
}>();

const emit = defineEmits<{
  (e: 'update:open', open: boolean): void;
}>();

const { t } = useAppLocale();

// 可选的摘要采样消息条数档位
const LIMIT_OPTIONS = [10, 20, 30, 50] as const;

const limit = ref<number>(20);
const loading = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);
const digest = ref<B23ChannelDigestResult | null>(null);

let activeController: AbortController | null = null;

/** 中止当前在途的频道摘要请求 */
function cancelActive(): void {
  activeController?.abort();
  activeController = null;
}

onBeforeUnmount(cancelActive);

// 弹窗打开或目标频道切换时中止旧请求并重新生成摘要
watch(
  () => [props.open, props.channelId] as const,
  ([isOpen, channelId]) => {
    cancelActive();
    if (!isOpen || !channelId) return;
    void loadDigest();
  },
  { immediate: true }
);

/** 按当前 `limit` 向后端请求频道 AI 摘要，并分类处理不可用/无权限/通用失败 */
async function loadDigest(): Promise<void> {
  if (!props.channelId) return;
  cancelActive();
  const controller = new AbortController();
  activeController = controller;
  loading.value = true;
  unavailable.value = false;
  errorMessage.value = null;

  try {
    digest.value = await v2AiDigestChannel(
      props.channelId,
      { limit: limit.value },
      { signal: controller.signal }
    );
  } catch (err) {
    if (controller.signal.aborted) return;
    const kind = classifyB23Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b23.common.unavailable');
    } else if (kind === 'forbidden') {
      errorMessage.value = t('b23.common.forbidden');
    } else {
      errorMessage.value = t('b23.channelDigest.failed');
      toast.error(errorMessage.value);
    }
  } finally {
    if (activeController === controller) activeController = null;
    loading.value = false;
  }
}

/** 切换摘要消息条数窗口并在弹窗处于打开态时立即刷新结果 */
function selectLimit(nextLimit: number): void {
  if (limit.value === nextLimit) return;
  limit.value = nextLimit;
  if (props.open && props.channelId) {
    void loadDigest();
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="flex max-h-[85vh] flex-col overflow-hidden p-0 sm:max-w-lg">
      <DialogHeader class="border-b border-border/60 px-5 pt-5 pb-4">
        <DialogTitle class="flex items-center gap-2">
          <Sparkles class="h-4 w-4 text-primary" />
          {{ t('b23.channelDigest.title') }}
        </DialogTitle>
        <DialogDescription>
          {{
            channelName
              ? t('b23.channelDigest.descriptionNamed', { channel: channelName })
              : t('b23.channelDigest.description')
          }}
        </DialogDescription>
      </DialogHeader>

      <!-- 采样消息条数切换与手动重新生成工具栏 -->
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 px-5 py-3">
        <div class="inline-flex rounded-full bg-secondary/70 p-0.5">
          <button
            v-for="option in LIMIT_OPTIONS"
            :key="option"
            type="button"
            class="rounded-full px-2.5 py-1 text-xs font-medium tabular-nums transition-colors"
            :class="
              limit === option
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            "
            @click="selectLimit(option)"
          >
            {{ option }}
          </button>
        </div>
        <Button size="sm" variant="outline" :disabled="loading" @click="loadDigest">
          <Loader2 v-if="loading" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
          {{ t('b23.channelDigest.refresh') }}
        </Button>
      </div>

      <ScrollArea class="min-h-0 flex-1 px-5 py-4">
        <div
          v-if="loading"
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
          v-else-if="digest?.status === 'empty'"
          class="py-10 text-center text-sm text-muted-foreground"
        >
          {{ t('b23.channelDigest.empty') }}
        </div>

        <LiquidGlassSurface
          v-else-if="digest?.text"
          preset="island"
          class="space-y-3 rounded-2xl p-4"
        >
          <p class="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
            {{ digest.text }}
          </p>
          <div v-if="digest.sources.length > 0" class="flex flex-wrap gap-1.5">
            <span
              v-for="src in digest.sources"
              :key="src.id"
              class="rounded-full bg-secondary px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground"
            >
              #{{ src.id }}
            </span>
          </div>
        </LiquidGlassSurface>
      </ScrollArea>
    </DialogContent>
  </Dialog>
</template>
