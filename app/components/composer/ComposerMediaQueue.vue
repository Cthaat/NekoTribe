<script setup lang="ts">
import { computed, nextTick } from 'vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { GripVertical, PlayCircle, WandSparkles, X } from 'lucide-vue-next';
import { validImageAltText } from '@/api/v2/ai-vision';
import { reorderArray, useDragReorder } from '@/composables/useDragReorder';
import B13UploadProgressCard from '@/components/b13/B13UploadProgressCard.vue';
import type { ComposerDraft } from '@/composables/useComposerDraft';

const props = defineProps<{ draft: ComposerDraft }>();
const { t } = useAppLocale();
const {
  mediaDrafts, mediaBusy, describingImage, preparingMedia, visionSuggestion,
  b13Upload, removeMedia, suggestImageDetails, applyImageDetails,
  cancelMediaUpload, handleSubmit
} = props.draft;

const mediaGridClass = computed(() => ({
  'grid-cols-1': mediaDrafts.value.length === 1,
  'grid-cols-2': mediaDrafts.value.length > 1
}));

function formatFileSize(size: number): string {
  if (size < 1024 * 1024) {
    return `${Math.max(size / 1024, 1).toFixed(0)} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

const canReorder = computed(() => mediaDrafts.value.length > 1 && !mediaBusy.value);
const mediaReorder = useDragReorder(moveMedia);

function mediaLabel(index: number): string {
  const position = t('media.attachmentNumber', { number: index + 1 });
  return `${position} / ${mediaDrafts.value.length} · ${mediaDrafts.value[index]?.file.name ?? ''}`;
}

function moveMedia(from: number, to: number): void {
  if (!canReorder.value) return;
  mediaDrafts.value = reorderArray(mediaDrafts.value, from, to);
}

async function moveByKey(index: number, event: KeyboardEvent): Promise<void> {
  if (!canReorder.value || mediaReorder.draggingIndex.value !== null ||
      event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey ||
      event.metaKey || event.shiftKey || event.target !== event.currentTarget) return;

  const { key } = event;
  const step = key === 'ArrowLeft' || key === 'ArrowUp' ? -1
    : key === 'ArrowRight' || key === 'ArrowDown' ? 1 : 0;
  if (!step) return;

  event.preventDefault();
  const next = index + step;
  if (next < 0 || next >= mediaDrafts.value.length) return;
  const card = event.currentTarget as HTMLElement;
  moveMedia(index, next);
  // The keyed card can lose focus when Vue moves it in the grid.
  await nextTick();
  if (card.isConnected && canReorder.value) card.focus();
}
</script>

<template>
  <TransitionGroup
    v-if="mediaDrafts.length > 0"
    name="feed"
    tag="div"
    class="grid gap-3"
    :class="mediaGridClass"
  >
    <div
      v-for="(draft, index) in mediaDrafts"
      :key="draft.id"
      :data-reorder-index="index"
      role="group"
      :tabindex="canReorder ? 0 : undefined"
      :aria-label="mediaLabel(index)"
      :aria-keyshortcuts="canReorder ? 'ArrowLeft ArrowRight ArrowUp ArrowDown' : undefined"
      @keydown.self="moveByKey(index, $event)"
      class="group/media focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring overflow-hidden rounded-lg border border-border/70 bg-muted/30 transition-[box-shadow,border-color] duration-150"
      :class="[
        canReorder && (mediaReorder.draggingIndex.value === index ? 'relative z-30 scale-[1.02] cursor-grabbing ring-2 ring-primary/50 shadow-[var(--elevated-surface-shadow)] select-none' : 'cursor-grab'),
        mediaReorder.draggingIndex.value !== index && mediaReorder.overIndex.value === index && mediaReorder.draggingIndex.value !== null && 'border-primary/60',
      ]"
      :style="mediaReorder.draggingIndex.value === index ? { transform: `translate3d(${mediaReorder.dragOffset.value.x}px, ${mediaReorder.dragOffset.value.y}px, 0) scale(1.02)`, transition: 'none' } : undefined"
      @pointerdown="canReorder && mediaReorder.onPointerDown(index, $event)"
      @pointermove="mediaReorder.onPointerMove($event)"
      @pointerup="mediaReorder.onPointerUp($event)"
      @pointercancel="mediaReorder.onPointerCancel($event)"
    >
      <div class="relative aspect-video bg-muted">
        <img
          v-if="draft.kind === 'image'"
          :src="draft.previewUrl"
          draggable="false"
          class="h-full w-full object-cover"
          :alt="t('post.composer.mediaPreviewAlt')"
        />
        <video
          v-else
          :src="draft.previewUrl"
          class="h-full w-full object-cover"
          muted
          playsinline
        />
        <div
          v-if="canReorder"
          aria-hidden="true"
          class="pointer-events-none absolute left-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-background/85 text-muted-foreground opacity-80 shadow-xs ring-1 ring-border/60 transition-opacity group-hover/media:opacity-100"
        >
          <GripVertical class="h-3.5 w-3.5" />
        </div>
        <div
          v-if="draft.kind === 'video'"
          class="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25"
        >
          <PlayCircle class="h-10 w-10 text-white/90" />
        </div>
        <button
          type="button"
          class="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-background/90 text-foreground opacity-0 shadow-sm ring-1 ring-border/60 transition group-hover/media:opacity-100 hover:bg-background"
          :aria-label="t('post.composer.removeMedia')"
          :disabled="mediaBusy"
          @click="removeMedia(draft)"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
      <div class="space-y-2 p-3">
        <div class="flex items-center justify-between gap-2">
          <span class="truncate text-[11px] text-muted-foreground">
            {{ draft.file.name }}
          </span>
          <span
            class="shrink-0 text-[11px] tabular-nums text-muted-foreground"
          >
            {{ formatFileSize(draft.file.size) }}
          </span>
        </div>
        <Input
          v-model="draft.altText"
          :disabled="mediaBusy || (draft.kind !== 'image' && draft.mediaId !== undefined)"
          :placeholder="t('post.composer.altTextPlaceholder')"
          maxlength="500"
          class="h-8 text-xs"
        />
        <Input
          v-model="draft.description"
          :disabled="mediaBusy || draft.mediaId !== undefined"
          :placeholder="
            t('post.composer.mediaDescriptionPlaceholder')
          "
          maxlength="240"
          class="h-8 text-xs"
        />
        <Button v-if="draft.kind === 'image' && ['image/jpeg','image/png','image/webp'].includes(draft.file.type)"
          type="button" size="sm" variant="outline" class="rounded-md" :disabled="mediaBusy" @click="suggestImageDetails(draft)">
          <WandSparkles class="size-4" aria-hidden="true" />
          {{ describingImage === draft.id ? t('aiVision.generating') : t('aiVision.suggest') }}
        </Button>
      </div>
    </div>
  </TransitionGroup>

  <B13UploadProgressCard
    v-if="b13Upload.isEnabled.value && b13Upload.activeProgress.value && (preparingMedia || b13Upload.activeProgress.value.stage === 'failed')"
    :progress="b13Upload.activeProgress.value"
    :can-cancel="preparingMedia || b13Upload.activeProgress.value.stage === 'failed'"
    @cancel="cancelMediaUpload()"
    @retry="void handleSubmit()"
  />

  <Dialog :open="!!visionSuggestion" @update:open="open => { if (!open) visionSuggestion = null; }">
    <DialogContent v-if="visionSuggestion">
      <DialogTitle>{{ t('aiVision.suggest') }}</DialogTitle>
      <DialogDescription>{{ t('aiVision.review') }}</DialogDescription>
      <div class="grid gap-3">
        <label class="grid gap-2 text-sm">
          {{ t('aiVision.altText') }}
          <Textarea v-model="visionSuggestion.altText" maxlength="500" rows="3" />
        </label>
        <div v-if="visionSuggestion.tags.length" class="flex flex-wrap gap-3">
          <label v-for="tag in visionSuggestion.tags" :key="tag" class="flex items-center gap-1 text-sm">
            <input v-model="visionSuggestion.selectedTags" type="checkbox" :value="tag">
            #{{ tag }}
          </label>
        </div>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" @click="visionSuggestion = null">{{ t('aiVision.cancel') }}</Button>
        <Button type="button"
          :disabled="!visionSuggestion.altText.trim() || !validImageAltText(visionSuggestion.altText.trim())"
          @click="applyImageDetails">{{ t('aiVision.apply') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
