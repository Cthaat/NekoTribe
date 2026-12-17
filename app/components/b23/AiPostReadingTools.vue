<!--
  B23 帖子 AI 阅读工具栏（AiPostReadingTools）：
  为单条帖子提供“AI 翻译”与“AI 摘要”两项独立按需弹窗工具；两类请求各自维护独立 `AbortController` 并在组件卸载时统一中止，
  支持按 UTF-8 字节上限守卫翻译输入、按当前界面语言推导默认目标语种，以及摘要时切换是否纳入评论上下文。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import {
  AlertCircle,
  BookOpenCheck,
  Languages,
  Loader2,
  Sparkles
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import {
  v2AiSummarizePost,
  v2AiTranslateText
} from '@/api/v2/b23-ai-reading';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Switch } from '@/components/ui/switch';
import {
  B23_LANGUAGE_TAGS,
  B23_TRANSLATE_MAX_BYTES,
  classifyB23Error,
  utf8ByteLength,
  type B23LanguageTag,
  type B23PostSummaryResult,
  type B23TranslateResult
} from '@/utils/b23-ai-reading';

const props = defineProps<{
  postId: number;
  content: string;
}>();

const { t, locale } = useAppLocale();

// 翻译状态组：中文界面默认译为英文，非中文界面默认译为简体中文
const translateOpen = ref(false);
const targetLanguage = ref<B23LanguageTag>(
  locale.value === 'zh' ? 'en' : 'zh-Hans'
);
const translating = ref(false);
const translation = ref<B23TranslateResult | null>(null);
const translateUnavailable = ref(false);
const translateError = ref<string | null>(null);

// 帖子摘要状态组：支持实时开关是否将评论纳入总结范围
const summaryOpen = ref(false);
const includeComments = ref(false);
const summarizing = ref(false);
const summaryResult = ref<B23PostSummaryResult | null>(null);
const summaryUnavailable = ref(false);
const summaryError = ref<string | null>(null);

let translateController: AbortController | null = null;
let summaryController: AbortController | null = null;

/** 卸载前中止翻译与摘要两条通道的在途请求 */
function cancelAll(): void {
  translateController?.abort();
  translateController = null;
  summaryController?.abort();
  summaryController = null;
}

onBeforeUnmount(cancelAll);

// 按 UTF-8 字节数校验待译正文，避免超长文本触发服务端拒收
const trimmedContent = computed(() => props.content.trim());
const canTranslate = computed(
  () =>
    trimmedContent.value.length > 0 &&
    utf8ByteLength(trimmedContent.value) <= B23_TRANSLATE_MAX_BYTES
);

/** 调用 B23 文本翻译接口，中止前一次翻译请求并按错误类型降级展示 */
async function runTranslate(): Promise<void> {
  if (!trimmedContent.value) {
    translateError.value = t('b23.translate.emptyInput');
    return;
  }
  if (!canTranslate.value) {
    translateError.value = t('b23.translate.tooLong');
    return;
  }
  translateController?.abort();
  const controller = new AbortController();
  translateController = controller;
  translating.value = true;
  translateUnavailable.value = false;
  translateError.value = null;

  try {
    translation.value = await v2AiTranslateText(
      {
        text: trimmedContent.value,
        target_language: targetLanguage.value
      },
      { signal: controller.signal }
    );
  } catch (err) {
    if (controller.signal.aborted) return;
    const kind = classifyB23Error(err);
    if (kind === 'unavailable') {
      translateUnavailable.value = true;
      translateError.value = t('b23.common.unavailable');
    } else if (kind === 'validation') {
      translateError.value = t('b23.translate.validationError');
    } else {
      translateError.value = t('b23.translate.failed');
      toast.error(translateError.value);
    }
  } finally {
    if (translateController === controller) translateController = null;
    translating.value = false;
  }
}

/** 打开翻译弹窗；若尚未产生译文且正文符合长度限制，则自动发起首次翻译 */
function openTranslateDialog(): void {
  translateOpen.value = true;
  if (!translation.value && canTranslate.value) {
    void runTranslate();
  }
}

/** 调用 B23 帖子摘要接口，根据 `includeComments` 决定是否包含评论上下文 */
async function runSummarize(): Promise<void> {
  summaryController?.abort();
  const controller = new AbortController();
  summaryController = controller;
  summarizing.value = true;
  summaryUnavailable.value = false;
  summaryError.value = null;

  try {
    summaryResult.value = await v2AiSummarizePost(
      props.postId,
      { include_comments: includeComments.value },
      { signal: controller.signal }
    );
  } catch (err) {
    if (controller.signal.aborted) return;
    const kind = classifyB23Error(err);
    if (kind === 'unavailable') {
      summaryUnavailable.value = true;
      summaryError.value = t('b23.common.unavailable');
    } else if (kind === 'forbidden') {
      summaryError.value = t('b23.common.forbidden');
    } else {
      summaryError.value = t('b23.postSummary.failed');
      toast.error(summaryError.value);
    }
  } finally {
    if (summaryController === controller) summaryController = null;
    summarizing.value = false;
  }
}

/** 打开摘要弹窗并立即拉取最新摘要 */
function openSummaryDialog(): void {
  summaryOpen.value = true;
  void runSummarize();
}
</script>

<template>
  <div class="inline-flex flex-wrap items-center gap-2">
    <button
      v-if="trimmedContent.length > 0"
      type="button"
      class="pressable inline-flex items-center gap-1.5 rounded-xl bg-secondary px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
      @click="openTranslateDialog"
    >
      <Languages class="size-3.5 text-primary" />
      <span>{{ t('b23.translate.button') }}</span>
    </button>

    <button
      type="button"
      class="pressable inline-flex items-center gap-1.5 rounded-xl bg-secondary px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
      @click="openSummaryDialog"
    >
      <BookOpenCheck class="size-3.5 text-primary" />
      <span>{{ t('b23.postSummary.button') }}</span>
    </button>

    <!-- AI 翻译弹窗：选择目标语种并展示译文 -->
    <Dialog v-model:open="translateOpen">
      <DialogContent class="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle class="flex items-center gap-2">
            <Languages class="h-4 w-4 text-primary" />
            {{ t('b23.translate.title') }}
          </DialogTitle>
          <DialogDescription>
            {{ t('b23.translate.description') }}
          </DialogDescription>
        </DialogHeader>

        <div class="space-y-4">
          <div class="flex items-center gap-2">
            <Label for="b23-target-lang" class="shrink-0 text-xs">
              {{ t('b23.translate.targetLabel') }}
            </Label>
            <Select v-model="targetLanguage">
              <SelectTrigger id="b23-target-lang" class="h-8 flex-1 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem
                  v-for="tag in B23_LANGUAGE_TAGS"
                  :key="tag"
                  :value="tag"
                >
                  {{ t(`b23.languages.${tag}`) }} ({{ tag }})
                </SelectItem>
              </SelectContent>
            </Select>
            <Button
              size="sm"
              :disabled="translating || !canTranslate"
              @click="runTranslate"
            >
              <Loader2 v-if="translating" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
              {{ t('b23.translate.run') }}
            </Button>
          </div>

          <div
            v-if="translateError"
            class="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/40 p-3 text-sm"
            :class="translateUnavailable ? 'text-muted-foreground' : 'text-destructive'"
            role="alert"
          >
            <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
            <span>{{ translateError }}</span>
          </div>

          <LiquidGlassSurface
            v-else-if="translation"
            preset="popover"
            class="rounded-2xl p-4"
          >
            <div class="mb-1.5 text-[11px] font-medium text-muted-foreground">
              {{ translation.target_language }}
            </div>
            <p class="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
              {{ translation.text }}
            </p>
          </LiquidGlassSurface>
        </div>
      </DialogContent>
    </Dialog>

    <!-- AI 帖子摘要弹窗：可切换是否包含评论并展示引用来源标签 -->
    <Dialog v-model:open="summaryOpen">
      <DialogContent class="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle class="flex items-center gap-2">
            <Sparkles class="h-4 w-4 text-primary" />
            {{ t('b23.postSummary.title') }}
          </DialogTitle>
          <DialogDescription>
            {{ t('b23.postSummary.description') }}
          </DialogDescription>
        </DialogHeader>

        <div class="space-y-4">
          <div class="flex items-center justify-between rounded-xl border border-border/60 bg-muted/30 px-3.5 py-2.5">
            <Label for="b23-include-comments" class="text-xs font-medium">
              {{ t('b23.postSummary.includeComments') }}
            </Label>
            <Switch
              id="b23-include-comments"
              v-model="includeComments"
              :disabled="summarizing"
              @update:model-value="runSummarize"
            />
          </div>

          <div
            v-if="summarizing"
            class="flex items-center justify-center py-8 text-muted-foreground"
          >
            <Loader2 class="h-5 w-5 animate-spin" />
          </div>

          <div
            v-else-if="summaryError"
            class="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/40 p-3 text-sm"
            :class="summaryUnavailable ? 'text-muted-foreground' : 'text-destructive'"
            role="alert"
          >
            <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
            <span>{{ summaryError }}</span>
          </div>

          <div
            v-else-if="summaryResult?.status === 'empty'"
            class="py-6 text-center text-sm text-muted-foreground"
          >
            {{ t('b23.postSummary.empty') }}
          </div>

          <LiquidGlassSurface
            v-else-if="summaryResult?.text"
            preset="island"
            class="space-y-3 rounded-2xl p-4"
          >
            <p class="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
              {{ summaryResult.text }}
            </p>
            <div v-if="summaryResult.sources.length > 0" class="flex flex-wrap gap-1.5">
              <span
                v-for="src in summaryResult.sources"
                :key="`${src.kind}-${src.id}`"
                class="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground"
              >
                {{ src.kind === 'post' ? t('b23.sources.post') : t('b23.sources.comment') }} #{{ src.id }}
              </span>
            </div>
          </LiquidGlassSurface>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>
