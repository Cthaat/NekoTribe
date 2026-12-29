<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { Textarea } from '@/components/ui/textarea';
import MentionPicker from '../MentionPicker.vue';
import type { ComposerDraft } from '@/composables/useComposerDraft';

const props = defineProps<{ draft: ComposerDraft }>();
const { t } = useAppLocale();
const {
  tweetContent, selectedMentions, showMentionPicker, isDraggingMedia, handlePaste
} = props.draft;

interface MentionItem {
  type: string;
  id: string;
  userId?: string;
  displayName: string;
}

const textareaEl = ref<HTMLTextAreaElement | null>(null);
const mentionSearchQuery = ref('');
const mentionPickerPosition = ref({ top: 0, left: 0 });
const mentionStartIndex = ref(-1);
const mentionPickerRef =
  ref<InstanceType<typeof MentionPicker>>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function insertAtCursor(value: string): void {
  const textarea = textareaEl.value;
  const current = tweetContent.value;
  const start = textarea?.selectionStart ?? current.length;
  const end = textarea?.selectionEnd ?? current.length;
  tweetContent.value =
    current.slice(0, start) + value + current.slice(end);

  void nextTick(() => {
    const nextPosition = start + value.length;
    textarea?.setSelectionRange(nextPosition, nextPosition);
    textarea?.focus();
  });
}

function startMention(): void {
  insertAtCursor('@');
  void nextTick(() => {
    const textarea = textareaEl.value;
    if (!textarea) return;
    updateMentionPicker(
      tweetContent.value,
      textarea.selectionStart,
      textarea
    );
  });
}

function removeMention(username: string): void {
  const pattern = new RegExp(
    `@${escapeRegExp(username)}\\b\\s?`,
    'g'
  );
  tweetContent.value = tweetContent.value.replace(pattern, '');
  selectedMentions.value = selectedMentions.value.filter(
    item => item.username !== username
  );
}

function updateMentionPicker(
  content: string,
  cursorPos: number,
  textarea: HTMLTextAreaElement
): void {
  const textBeforeCursor = content.substring(0, cursorPos);
  const match = textBeforeCursor.match(
    /(^|\s)@([\p{L}\p{N}_-]*)$/u
  );

  if (!match) {
    showMentionPicker.value = false;
    return;
  }

  const query = match[2] ?? '';
  mentionStartIndex.value = cursorPos - query.length - 1;
  mentionSearchQuery.value = query;
  showMentionPicker.value = true;

  void nextTick(() => {
    const rect = textarea.getBoundingClientRect();
    const pickerWidth = Math.min(320, window.innerWidth - 16);
    mentionPickerPosition.value = {
      top: Math.min(rect.top + 72, window.innerHeight - 360),
      left: Math.max(
        8,
        Math.min(rect.left + 12, window.innerWidth - pickerWidth - 8)
      )
    };
  });
}

function handleInput(event: Event): void {
  const textarea = event.target as HTMLTextAreaElement;
  textareaEl.value = textarea;
  updateMentionPicker(
    textarea.value,
    textarea.selectionStart,
    textarea
  );
}

function handleMentionSelect(item: MentionItem): void {
  if (
    !textareaEl.value ||
    mentionStartIndex.value < 0 ||
    item.type !== 'user'
  ) {
    return;
  }

  const textarea = textareaEl.value;
  const content = tweetContent.value;
  let endPos = mentionStartIndex.value + 1;

  while (
    endPos < content.length &&
    !/\s/u.test(content[endPos] ?? '')
  ) {
    endPos++;
  }

  const mentionText = `@${item.id}`;
  tweetContent.value =
    content.substring(0, mentionStartIndex.value) +
    mentionText +
    ' ' +
    content.substring(endPos);

  const userId = Number(item.userId);
  if (Number.isFinite(userId) && userId > 0) {
    const exists = selectedMentions.value.some(
      mention => mention.userId === userId
    );
    if (!exists) {
      selectedMentions.value = [
        ...selectedMentions.value,
        {
          username: item.id,
          userId,
          displayName: item.displayName
        }
      ];
    }
  }

  void nextTick(() => {
    const nextPosition =
      mentionStartIndex.value + mentionText.length + 1;
    textarea.setSelectionRange(nextPosition, nextPosition);
    textarea.focus();
  });

  showMentionPicker.value = false;
}

function handleKeyDown(event: KeyboardEvent): void {
  textareaEl.value = event.target as HTMLTextAreaElement;
  if (showMentionPicker.value && mentionPickerRef.value) {
    mentionPickerRef.value.handleKeyDown(event);
  }
}

defineExpose({ insertAtCursor, startMention, removeMention });
</script>

<template>
  <div
    class="relative rounded-lg transition-colors"
    :class="{
      'bg-primary/5 ring-2 ring-primary/15':
        isDraggingMedia
    }"
  >
    <Textarea
      v-model="tweetContent"
      :placeholder="t('post.composer.placeholder')"
      class="min-h-40 resize-none border-0 bg-transparent dark:bg-transparent p-1 text-base leading-relaxed shadow-none focus-visible:ring-0 md:text-base"
      @input="handleInput"
      @keydown="handleKeyDown"
      @paste="handlePaste"
    />
    <div
      class="pointer-events-none absolute inset-x-2 bottom-2 text-xs text-muted-foreground"
      :class="{ hidden: !isDraggingMedia }"
    >
      {{ t('post.composer.dropHint') }}
    </div>
  </div>
  <slot />
  <MentionPicker
    ref="mentionPickerRef"
    :show="showMentionPicker"
    :search-query="mentionSearchQuery"
    :position="mentionPickerPosition"
    @select="handleMentionSelect"
    @close="showMentionPicker = false"
  />
</template>
