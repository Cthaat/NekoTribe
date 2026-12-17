<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { AlertCircle, Loader2, Sparkles } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { v2AiDigestChannel } from '@/api/v2/b23-ai-reading';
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
const localePath = useLocalePath();

const LIMIT_OPTIONS = [10, 20, 30, 50] as const;

const limit = ref<number>(20);
const loading = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);
const digest = ref<B23ChannelDigestResult | null>(null);

let activeController: AbortController | null = null;

function cancelActive(): void {
  activeController?.abort();
  activeController = null;
}

onBeforeUnmount(cancelActive);

watch(
  () => [props.open, props.channelId] as const,
  ([isOpen, channelId]) => {
    cancelActive();
    if (!isOpen || !channelId) return;
    void loadDigest();
  },
  { immediate: true }
);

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

      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 px-5 py-3">
        <div class="inline-flex rounded-lg bg-muted p-0.5">
          <button
            v-for="option in LIMIT_OPTIONS"
            :key="option"
            type="button"
            class="cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium tabular-nums transition-colors"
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
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 p-3.5 text-sm"
          :class="unavailable ? 'text-muted-foreground' : 'text-destructive'"
          role="alert"
        >
          <div class="flex items-start gap-2">
            <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
            <span>{{ errorMessage }}</span>
          </div>
          <Button v-if="unavailable" variant="outline" size="sm" as-child>
            <NuxtLink :to="localePath('/account/ai-provider')">{{ t('aiUserProvider.title') }}</NuxtLink>
          </Button>
        </div>

        <div
          v-else-if="digest?.status === 'empty'"
          class="py-10 text-center text-sm text-muted-foreground"
        >
          {{ t('b23.channelDigest.empty') }}
        </div>

        <div
          v-else-if="digest?.text"
          class="space-y-3 rounded-lg border bg-card p-4 text-card-foreground shadow-xs"
        >
          <p class="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
            {{ digest.text }}
          </p>
          <div v-if="digest.sources.length > 0" class="flex flex-wrap gap-1.5">
            <span
              v-for="src in digest.sources"
              :key="src.id"
              class="rounded-md border bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground"
            >
              #{{ src.id }}
            </span>
          </div>
        </div>
      </ScrollArea>
    </DialogContent>
  </Dialog>
</template>
