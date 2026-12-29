<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue';
import type { Component } from 'vue';
import type { CreatePostFormVM, PreviewPostVM } from '@/types/posts';
import type { V2PostVisibility } from '@/types/v2';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
  AtSign,
  Globe,
  Hash,
  ImageUp,
  Lock,
  MapPin,
  MessageSquareQuote,
  MessageSquareReply,
  Plus,
  SmilePlus,
  Users,
  WandSparkles,
  X
} from 'lucide-vue-next';
import AppSendButton from '@/components/app/AppSendButton.vue';
import TweetPreviewCard from './TweetPreviewCard.vue';
import { useComposerDraft } from '@/composables/useComposerDraft';
import ComposerEditor from './composer/ComposerEditor.vue';
import ComposerMediaQueue from './composer/ComposerMediaQueue.vue';
import ComposerPollBuilder from './composer/ComposerPollBuilder.vue';

const props = withDefaults(
  defineProps<{
    replyTo?: PreviewPostVM;
    quoteTo?: PreviewPostVM;
    isSubmitting?: boolean;
    initialDraft?: string;
  }>(),
  {
    isSubmitting: false
  }
);

const emit = defineEmits<{
  (e: 'open-quote-dialog'): void;
  (e: 'open-reply-dialog'): void;
  (e: 'clear-reply'): void;
  (e: 'clear-quote'): void;
  (e: 'draft-published'): void;
  (
    e: 'submit',
    form: CreatePostFormVM
  ): void;
}>();

const { t } = useAppLocale();
const draft = useComposerDraft(props, emit);
const {
  visibility, location, tagInput, manualTags, tagNames, activeMentions,
  isDraggingMedia, mediaBusy, preparingMedia, characterCount, bodyLimit,
  isTweetDisabled, preferences, writingOpen, writingDraft, updateVisibility,
  handleFileSelect, handleDrop, addManualTag, removeManualTag, handleSubmit,
  reset, openWritingAssistant, applyWritingDraft
} = draft;
const editor = ref<InstanceType<typeof ComposerEditor> | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const AiConversation = defineAsyncComponent(() => import('./AiConversation.vue'));

const MAX_LOCATION_LENGTH = 60;
const toolbarButtonClass = 'flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';
const quickEmojis = [
  '🔥',
  '✨',
  '🚀',
  '💡',
  '👏',
  '❤️',
  '😄',
  '👀'
];

const visibilityOptions: Array<{
  value: V2PostVisibility;
  labelKey: string;
  icon: Component;
}> = [
  {
    value: 'public',
    labelKey: 'post.composer.visibility.public',
    icon: Globe
  },
  {
    value: 'followers',
    labelKey: 'post.composer.visibility.followers',
    icon: Users
  },
  {
    value: 'mentioned',
    labelKey: 'post.composer.visibility.mentioned',
    icon: AtSign
  },
  {
    value: 'private',
    labelKey: 'post.composer.visibility.private',
    icon: Lock
  }
];

const remainingCharacters = computed(
  () => bodyLimit.value - characterCount.value
);

const circumference = 2 * Math.PI * 14;

const progressOffset = computed(() => {
  const progress = Math.min(
    characterCount.value / bodyLimit.value,
    1
  );
  return circumference * (1 - progress);
});

const progressColorClass = computed(() => {
  if (characterCount.value > bodyLimit.value) {
    return 'text-destructive';
  }
  if (remainingCharacters.value <= 20) {
    return 'text-amber-500';
  }
  return 'text-primary';
});

const selectedVisibility = computed(
  () =>
    visibilityOptions.find(
      option => option.value === visibility.value
    ) ?? {
      value: 'public' as const,
      labelKey: 'post.composer.visibility.public',
      icon: Globe
    }
);

const contextPost = computed(() => props.replyTo ?? props.quoteTo);

const contextLabel = computed(() =>
  props.replyTo
    ? t('post.composer.replyingTo')
    : t('post.composer.quoting')
);

const contextIcon = computed(() =>
  props.replyTo ? MessageSquareReply : MessageSquareQuote
);

function triggerFileInput(): void {
  fileInputRef.value?.click();
}

function clearContext(): void {
  if (props.replyTo) emit('clear-reply');
  if (props.quoteTo) emit('clear-quote');
}

defineExpose({
  reset
});
</script>

<template>
  <div
    class="mobile-scroll-safe @container rounded-xl border border-border bg-card shadow-xs transition-[border-color,box-shadow] focus-within:border-ring/60 focus-within:ring-[3px] focus-within:ring-ring/15"
    @drop="handleDrop"
    @dragover.prevent="isDraggingMedia = true"
    @dragleave="isDraggingMedia = false"
  >
    <div class="space-y-3.5 p-4 sm:p-5">
      <div
        v-if="contextPost"
        class="rounded-lg border border-border/70 bg-muted/35 p-3"
      >
        <div class="mb-2 flex items-center justify-between gap-3">
          <span
            class="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
          >
            <component :is="contextIcon" class="h-3 w-3" />
            {{ contextLabel }}
          </span>
          <button
            type="button"
            class="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition hover:bg-secondary hover:text-foreground"
            :aria-label="t('post.composer.clearContext')"
            @click="clearContext"
          >
            <X class="h-4 w-4" />
          </button>
        </div>
        <TweetPreviewCard :tweet="contextPost" />
      </div>

      <ComposerEditor ref="editor" :draft="draft">
        <ComposerPollBuilder :draft="draft" :standalone="!replyTo && !quoteTo" />
      </ComposerEditor>
      <ComposerMediaQueue :draft="draft" />

      <div
        v-if="
          tagNames.length > 0 ||
          activeMentions.length > 0 ||
          location.trim()
        "
        class="flex flex-wrap gap-1.5"
      >
        <span
          v-for="tag in tagNames"
          :key="`tag-${tag}`"
          class="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground"
        >
          <Hash class="h-3 w-3" />
          {{ tag }}
          <button
            v-if="manualTags.includes(tag)"
            type="button"
            class="ml-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground"
            :aria-label="`${t('common.delete')} ${tag}`"
            @click="removeManualTag(tag)"
          >
            <X class="h-3 w-3" />
          </button>
        </span>
        <span
          v-for="mention in activeMentions"
          :key="`mention-${mention.userId}`"
          class="inline-flex items-center gap-1 rounded-full bg-sky-500/12 px-2.5 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300"
        >
          <AtSign class="h-3 w-3" />
          {{ mention.displayName }}
          <button
            type="button"
            class="ml-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full transition hover:bg-sky-200/60 dark:hover:bg-sky-900/40"
            :aria-label="`${t('common.delete')} ${mention.displayName}`"
            @click="editor?.removeMention(mention.username)"
          >
            <X class="h-3 w-3" />
          </button>
        </span>
        <span
          v-if="location.trim()"
          class="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
        >
          <MapPin class="h-3 w-3" />
          {{ location.trim() }}
          <button
            type="button"
            class="ml-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full transition hover:bg-emerald-200/60 dark:hover:bg-emerald-900/40"
            :aria-label="`${t('common.delete')} ${location}`"
            @click="location = ''"
          >
            <X class="h-3 w-3" />
          </button>
        </span>
      </div>
    </div>

    <div
      class="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-4 py-2.5 sm:px-5 @xl:flex-nowrap @xl:px-4"
    >
      <div class="flex flex-wrap items-center gap-1 [&_button]:rounded-md">
        <TooltipProvider>
          <Tooltip v-if="preferences.isLoggedIn">
            <TooltipTrigger as-child>
              <button type="button" :disabled="mediaBusy"
                :class="toolbarButtonClass"
                :aria-label="t('aiWriting.title')" @click="openWritingAssistant">
                <WandSparkles class="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>{{ t('aiWriting.title') }}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger as-child>
              <button
                type="button"
                :class="toolbarButtonClass"
                :aria-label="t('post.composer.addMedia')"
                @click="triggerFileInput"
              >
                <ImageUp class="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              {{ t('post.composer.addMedia') }}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger as-child>
              <button
                type="button"
                :class="toolbarButtonClass"
                :aria-label="t('post.composer.replyPost')"
                @click="emit('open-reply-dialog')"
              >
                <MessageSquareReply class="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              {{ t('post.composer.replyPost') }}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger as-child>
              <button
                type="button"
                :class="toolbarButtonClass"
                :aria-label="t('post.composer.quotePost')"
                @click="emit('open-quote-dialog')"
              >
                <MessageSquareQuote class="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              {{ t('post.composer.quotePost') }}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger as-child>
              <button
                type="button"
                :class="toolbarButtonClass"
                :aria-label="t('post.composer.addMention')"
                @click="editor?.startMention()"
              >
                <AtSign class="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              {{ t('post.composer.addMention') }}
            </TooltipContent>
          </Tooltip>

          <Popover>
            <Tooltip>
              <TooltipTrigger as-child>
                <PopoverTrigger as-child>
                  <button type="button" :class="toolbarButtonClass" :aria-label="t('post.composer.addTag')">
                    <Hash class="size-4" aria-hidden="true" />
                  </button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent>{{ t('post.composer.addTag') }}</TooltipContent>
            </Tooltip>
            <PopoverContent
              class="w-[min(18rem,calc(100vw-1rem))] rounded-lg border border-border p-3 shadow-md"
              align="start"
            >
              <div class="grid gap-2">
                <Label
                  for="post-tag-input"
                  class="text-xs font-medium"
                >
                  {{ t('post.composer.tagLabel') }}
                </Label>
                <div class="flex gap-2">
                  <Input
                    id="post-tag-input"
                    v-model="tagInput"
                    :placeholder="
                      t('post.composer.tagPlaceholder')
                    "
                    maxlength="32"
                    class="h-9"
                    @keydown.enter.prevent="addManualTag"
                  />
                  <Button
                    type="button"
                    size="icon"
                    class="h-9 w-9 shrink-0 rounded-md"
                    :aria-label="t('post.composer.addTag')"
                    @click="addManualTag"
                  >
                    <Plus class="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </PopoverContent>
          </Popover>

          <Popover>
            <Tooltip>
              <TooltipTrigger as-child>
                <PopoverTrigger as-child>
                  <button type="button" :class="toolbarButtonClass" :aria-label="t('post.composer.addLocation')">
                    <MapPin class="size-4" aria-hidden="true" />
                  </button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent>{{ t('post.composer.addLocation') }}</TooltipContent>
            </Tooltip>
            <PopoverContent
              class="w-[min(20rem,calc(100vw-1rem))] rounded-lg border border-border p-3 shadow-md"
              align="start"
            >
              <div class="grid gap-2">
                <Label
                  for="post-location-input"
                  class="text-xs font-medium"
                >
                  {{ t('post.composer.locationLabel') }}
                </Label>
                <Input
                  id="post-location-input"
                  v-model="location"
                  :maxlength="MAX_LOCATION_LENGTH"
                  :placeholder="
                    t('post.composer.locationPlaceholder')
                  "
                  class="h-9"
                />
              </div>
            </PopoverContent>
          </Popover>

          <Popover>
            <Tooltip>
              <TooltipTrigger as-child>
                <PopoverTrigger as-child>
                  <button type="button" :class="toolbarButtonClass" :aria-label="t('chat.actions.emoji')">
                    <SmilePlus class="size-4" />
                  </button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent>{{ t('chat.actions.emoji') }}</TooltipContent>
            </Tooltip>
            <PopoverContent
              class="w-[min(16rem,calc(100vw-1rem))] rounded-xl border-border/60 p-2"
              align="start"
            >
              <div class="grid grid-cols-4 gap-1">
                <button
                  v-for="emoji in quickEmojis"
                  :key="emoji"
                  type="button"
                  class="flex h-9 items-center justify-center rounded-md text-lg transition hover:bg-muted"
                  @click="editor?.insertAtCursor(emoji)"
                >
                  {{ emoji }}
                </button>
              </div>
            </PopoverContent>
          </Popover>
        </TooltipProvider>
      </div>

      <div class="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2 @xl:shrink-0">
        <Select
          :model-value="visibility"
          :disabled="mediaBusy"
          @update:model-value="updateVisibility"
        >
          <SelectTrigger
            size="sm"
            class="h-8 w-auto shrink-0 gap-1.5 text-xs"
            :aria-label="t('account.posts.form.visibility')"
          >
            <component
              :is="selectedVisibility.icon"
              class="size-3.5 text-muted-foreground"
            />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="option in visibilityOptions"
              :key="option.value"
              :value="option.value"
            >
              {{ t(option.labelKey) }}
            </SelectItem>
          </SelectContent>
        </Select>

        <div v-if="characterCount > 0" class="relative size-8 shrink-0">
          <svg class="h-full w-full" viewBox="0 0 32 32" aria-hidden="true">
            <circle
              cx="16"
              cy="16"
              r="14"
              fill="transparent"
              stroke="currentColor"
              stroke-width="2.5"
              class="text-muted"
            />
            <circle
              cx="16"
              cy="16"
              r="14"
              fill="transparent"
              stroke="currentColor"
              stroke-width="2.5"
              :stroke-dasharray="circumference"
              :stroke-dashoffset="progressOffset"
              :class="progressColorClass"
              class="origin-center -rotate-90 transform transition-[stroke-dashoffset,color] duration-[var(--dur-base)] ease-[var(--ease-emphasized)]"
            />
          </svg>
          <span
            v-if="remainingCharacters <= 20"
            class="absolute inset-0 flex items-center justify-center text-[10px] font-semibold tabular-nums"
            :class="progressColorClass"
          >
            {{ remainingCharacters }}
          </span>
        </div>

        <AppSendButton
          class="h-9 shrink-0 px-5 font-medium"
          :loading="isSubmitting || preparingMedia"
          :disabled="isTweetDisabled"
          @click="handleSubmit()"
        >
          {{
            isSubmitting || preparingMedia
              ? t('post.composePage.submitting')
              : t('post.composer.publish')
          }}
        </AppSendButton>
      </div>
    </div>

    <input
      ref="fileInputRef"
      type="file"
      multiple
      accept="image/*,video/*"
      class="hidden"
      @change="handleFileSelect"
    />
    <Dialog v-model:open="writingOpen">
      <DialogContent class="max-h-[90dvh] overflow-y-auto p-0 sm:max-h-[90dvh] sm:w-[calc(100%-2rem)] sm:max-w-5xl sm:p-0">
        <DialogTitle class="sr-only">{{ t('aiWriting.title') }}</DialogTitle>
        <DialogDescription class="sr-only">{{ t('aiWriting.composerSource') }}</DialogDescription>
        <AiConversation v-if="writingOpen" purpose="writing" :composer-draft="writingDraft" @apply-draft="applyWritingDraft" />
      </DialogContent>
    </Dialog>
  </div>
</template>
