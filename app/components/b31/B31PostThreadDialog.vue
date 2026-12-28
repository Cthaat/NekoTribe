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
  createdB31ThreadAnchor,
  matchesB31Thread,
  type B31ThreadAnchor,
  type B31PostThreadResult,
  type B31PostVisibility
} from '@/utils/b31-client';

const props = defineProps<{
  open: boolean;
  anchor?: B31ThreadAnchor;
}>();

const emit = defineEmits<{
  (e: 'update:open', open: boolean): void;
}>();

const { t } = useAppLocale();

const draftItems = ref<string[]>(['']);
const visibility = ref<B31PostVisibility>('public');
const submitting = ref(false);

const createdAnchor = ref<B31ThreadAnchor | null>(null);
const composing = computed(() => !props.anchor && !createdAnchor.value);
const loadingView = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);
const viewedThread = ref<B31PostThreadResult | null>(null);

let controller: AbortController | null = null;

function cancelActive(): void {
  controller?.abort();
  controller = null;
}

onBeforeUnmount(cancelActive);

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

watch(
  () => [props.open, props.anchor] as const,
  ([isOpen, anchor]) => {
    cancelActive();
    viewedThread.value = null;
    createdAnchor.value = null;
    errorMessage.value = null;
    loadingView.value = false;
    submitting.value = false;
    unavailable.value = false;
    if (isOpen && anchor) void loadThread(anchor);
  },
  { immediate: true }
);

async function loadThread(anchor: B31ThreadAnchor): Promise<void> {
  cancelActive();
  const next = new AbortController();
  controller = next;
  loadingView.value = true;
  viewedThread.value = null;
  errorMessage.value = null;
  unavailable.value = false;

  try {
    const result = await v2B31GetPostThread(anchor.id, { signal: next.signal });
    if (controller !== next) return;
    if (!matchesB31Thread(result, anchor)) throw new Error('B31_THREAD_MISMATCH');
    viewedThread.value = result;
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
    if (controller === next) {
      controller = null;
      loadingView.value = false;
    }
  }
}

function addSlot(): void {
  if (draftItems.value.length >= B31_MAX_THREAD_POSTS) return;
  draftItems.value = [...draftItems.value, ''];
}

function removeSlot(index: number): void {
  if (draftItems.value.length <= 1) return;
  draftItems.value = draftItems.value.filter((_, idx) => idx !== index);
}

async function submitCreate(): Promise<void> {
  if (!composing.value || !canSubmitCreate.value) return;
  const next = new AbortController();
  controller = next;
  submitting.value = true;
  try {
    const created = await v2B31CreatePostThread(
      { items: [...draftItems.value], visibility: visibility.value },
      { signal: next.signal }
    );
    if (controller !== next) return;
    const anchor = createdB31ThreadAnchor(created);
    draftItems.value = [''];
    createdAnchor.value = anchor;
    submitting.value = false;
    toast.success(t('b31.thread.created'));
    void loadThread(anchor);
  } catch (err) {
    if (controller !== next) return;
    const kind = classifyB31Error(err);
    toast.error(
      kind === 'validation'
        ? t('b31.thread.validationError')
        : t('b31.thread.createFailed')
    );
  } finally {
    if (controller === next) {
      controller = null;
      submitting.value = false;
    }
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
            composing
              ? t('b31.thread.composeTitle')
              : t('b31.thread.viewTitle')
          }}
        </DialogTitle>
        <DialogDescription>
          {{
            composing
              ? t('b31.thread.composeDescription', { max: B31_MAX_THREAD_POSTS })
              : t('b31.thread.viewDescription')
          }}
        </DialogDescription>
      </DialogHeader>

      <ScrollArea class="min-h-0 flex-1 px-5 py-4">
        <template v-if="composing">
          <div class="space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="inline-flex rounded-full bg-secondary/70 p-0.5">
                <button
                  :disabled="submitting"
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
                :disabled="submitting || draftItems.length >= B31_MAX_THREAD_POSTS"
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
                    :disabled="submitting"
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
                :disabled="submitting"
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

      <div
        v-if="composing"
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
