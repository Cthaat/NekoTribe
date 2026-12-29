<script setup lang="ts">
import PostPollEditor from '@/components/PostPollEditor.vue';
import PostDraftsDialog from '@/components/PostDraftsDialog.vue';
import { newPostPollDraft, postPollPayload } from '@/utils/post-poll-draft';
import { Button } from '@/components/ui/button';
import { X } from 'lucide-vue-next';
import type { ComposerDraft } from '@/composables/useComposerDraft';

const props = defineProps<{ draft: ComposerDraft; standalone: boolean }>();
const { t } = useAppLocale();
const {
  pollDraft, markdownEnabled, markdownReady, draftListOpen, savedDraftId,
  restoredMediaIds, characterCount, bodyLimit, preferences, mediaBusy,
  handleSubmit, resumeDraft
} = props.draft;


</script>

<template>
  <div v-if="standalone" class="flex flex-wrap items-center gap-1.5">
    <Button
      v-if="!pollDraft"
      type="button"
      size="sm"
      variant="outline"
      class="text-xs"
      :disabled="mediaBusy"
      @click="pollDraft = newPostPollDraft()"
    >
      {{ t('post.poll.add') }}
    </Button>
    <Button
      type="button"
      size="sm"
      variant="outline"
      class="text-xs aria-pressed:border-primary/40 aria-pressed:bg-primary/10 aria-pressed:text-primary"
      :aria-pressed="markdownEnabled"
      :disabled="mediaBusy"
      @click="markdownEnabled = !markdownEnabled"
    >
      {{ t('post.markdown.mode') }}
    </Button>
    <template v-if="preferences.isLoggedIn">
      <Button type="button" size="sm" variant="outline" class="text-xs" :disabled="mediaBusy" @click="draftListOpen = true">{{ t('post.drafts.title') }}</Button>
      <Button type="button" size="sm" variant="outline" class="text-xs" :disabled="mediaBusy || !markdownReady || (!!pollDraft && !postPollPayload(pollDraft))" @click="handleSubmit('save')">{{ t('post.drafts.save') }}</Button>
      <span v-if="savedDraftId !== null" class="text-xs text-muted-foreground">{{ t('post.drafts.editing') }}</span>
    </template>
    <span v-if="markdownEnabled" class="text-xs" :class="characterCount > bodyLimit ? 'text-destructive' : 'text-muted-foreground'">
      {{ t('post.markdown.size', {used:characterCount,limit:bodyLimit}) }}
    </span>
  </div>
  <PostPollEditor
    v-if="standalone && pollDraft"
    v-model="pollDraft"
    :disabled="mediaBusy"
  />
  <PostDraftsDialog v-model:open="draftListOpen" :group-id="0" @resume="resumeDraft"
    @removed="id => { if (id === savedDraftId) savedDraftId = null }" />
  <ul v-if="restoredMediaIds.length" class="flex flex-wrap gap-2">
    <li v-for="(id,index) in restoredMediaIds" :key="id" class="flex items-center gap-2 rounded-md border border-border/60 bg-muted/50 px-2.5 py-1 text-xs">
      <span>{{ t('post.drafts.attachment', {index:index+1}) }}</span>
      <Button type="button" size="icon" variant="ghost" class="size-5 rounded-md" :disabled="mediaBusy"
        :aria-label="t('post.drafts.removeAttachment')" @click="restoredMediaIds = restoredMediaIds.filter(item => item !== id)"><X class="size-3.5" /></Button>
    </li>
  </ul>
</template>
