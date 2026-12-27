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
  type B23LanguageTag,
  type B23PostSummaryResult,
  type B23TranslateResult
} from '@/utils/b23-ai-reading';
import { utf8ByteLength } from '@/utils/utf8';

const props = defineProps<{
  postId: number;
  content: string;
}>();

const { t, locale } = useAppLocale();
const localePath = useLocalePath();

const translateOpen = ref(false);
const targetLanguage = ref<B23LanguageTag>(
  locale.value === 'zh' ? 'en' : 'zh-Hans'
);
const translating = ref(false);
const translation = ref<B23TranslateResult | null>(null);
const translateUnavailable = ref(false);
const translateError = ref<string | null>(null);

const summaryOpen = ref(false);
const includeComments = ref(false);
const summarizing = ref(false);
const summaryResult = ref<B23PostSummaryResult | null>(null);
const summaryUnavailable = ref(false);
const summaryError = ref<string | null>(null);

let translateController: AbortController | null = null;
let summaryController: AbortController | null = null;

function cancelAll(): void {
  translateController?.abort();
  translateController = null;
  summaryController?.abort();
  summaryController = null;
}

onBeforeUnmount(cancelAll);

const trimmedContent = computed(() => props.content.trim());
const canTranslate = computed(
  () =>
    trimmedContent.value.length > 0 &&
    utf8ByteLength(trimmedContent.value) <= B23_TRANSLATE_MAX_BYTES
);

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

function openTranslateDialog(): void {
  translateOpen.value = true;
  if (!translation.value && canTranslate.value) {
    void runTranslate();
  }
}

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

function openSummaryDialog(): void {
  summaryOpen.value = true;
  void runSummarize();
}
</script>

<template>
  <div class="inline-flex flex-wrap items-center gap-1">
    <Button
      v-if="trimmedContent.length > 0"
      type="button"
      variant="outline"
      size="sm"
      class="h-8 gap-1 px-2 text-xs"
      @click="openTranslateDialog"
    >
      <Languages class="size-3.5 text-primary" />
      <span>{{ t('b23.translate.button') }}</span>
    </Button>

    <Button
      type="button"
      variant="outline"
      size="sm"
      class="h-8 gap-1 px-2 text-xs"
      @click="openSummaryDialog"
    >
      <BookOpenCheck class="size-3.5 text-primary" />
      <span>{{ t('b23.postSummary.button') }}</span>
    </Button>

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
            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 p-3 text-sm"
            :class="translateUnavailable ? 'text-muted-foreground' : 'text-destructive'"
            role="alert"
          >
            <div class="flex items-start gap-2">
              <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
              <span>{{ translateError }}</span>
            </div>
            <Button v-if="translateUnavailable" variant="outline" size="sm" as-child>
              <NuxtLink :to="localePath('/account/ai-provider')">{{ t('aiUserProvider.title') }}</NuxtLink>
            </Button>
          </div>

          <div
            v-else-if="translation"
            class="rounded-lg border bg-card p-4 text-card-foreground shadow-xs"
          >
            <div class="mb-1.5 text-[11px] font-medium text-muted-foreground">
              {{ translation.target_language }}
            </div>
            <p class="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
              {{ translation.text }}
            </p>
          </div>
        </div>
      </DialogContent>
    </Dialog>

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
            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 p-3 text-sm"
            :class="summaryUnavailable ? 'text-muted-foreground' : 'text-destructive'"
            role="alert"
          >
            <div class="flex items-start gap-2">
              <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
              <span>{{ summaryError }}</span>
            </div>
            <Button v-if="summaryUnavailable" variant="outline" size="sm" as-child>
              <NuxtLink :to="localePath('/account/ai-provider')">{{ t('aiUserProvider.title') }}</NuxtLink>
            </Button>
          </div>

          <div
            v-else-if="summaryResult?.status === 'empty'"
            class="py-6 text-center text-sm text-muted-foreground"
          >
            {{ t('b23.postSummary.empty') }}
          </div>

          <div
            v-else-if="summaryResult?.text"
            class="space-y-3 rounded-lg border bg-card p-4 text-card-foreground shadow-xs"
          >
            <p class="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
              {{ summaryResult.text }}
            </p>
            <div v-if="summaryResult.sources.length > 0" class="flex flex-wrap gap-1.5">
              <span
                v-for="src in summaryResult.sources"
                :key="`${src.kind}-${src.id}`"
                class="rounded-md border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
              >
                {{ src.kind === 'post' ? t('b23.sources.post') : t('b23.sources.comment') }} #{{ src.id }}
              </span>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>
