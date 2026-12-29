import { openPostPollDraft, postPollPayload, type PostPollDraft } from '@/utils/post-poll-draft';
import { markdownBytes, markdownExcerpt, maxMarkdownBytes, validMarkdownBody } from '@/utils/post-markdown';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { CreatePostFormVM, PreviewPostVM } from '@/types/posts';
import type { V2PostDraft, V2PostDraftInput, V2PostVisibility } from '@/types/v2';
import { toast } from 'vue-sonner';
import { v2DeleteMedia, v2UploadMedia } from '@/api/v2/posts';
import { v2PublishPostDraft, v2SavePostDraft } from '@/api/v2/post-drafts';
import { describeAiMedia, updateImageAltText, validImageAltText } from '@/api/v2/ai-vision';
import { usePreferenceStore } from '@/stores/user';
import { isPrivateMediaContent } from '@/utils/private-media';
import { authQueueFor } from '@/services/auth-request-queue';
import { useB13MediaUpload } from '@/composables/useB13MediaUpload';

interface MediaDraft {
  id: string;
  file: File;
  previewUrl: string;
  kind: 'image' | 'video';
  altText: string;
  description: string;
  mediaId?: number;
  uploadedAltText?: string;
  accessScope?: 'public' | 'post';
}

interface MentionDraft {
  username: string;
  userId: number;
  displayName: string;
}

interface ComposerProps {
  replyTo?: PreviewPostVM;
  quoteTo?: PreviewPostVM;
  isSubmitting: boolean;
  initialDraft?: string;
}

interface DraftEvents {
  (e: 'draft-published'): void;
  (e: 'submit', form: CreatePostFormVM): void;
}

const MAX_CHARS = 280;
const MAX_MEDIA = 4;
const MAX_TAGS = 8;

function uniqueValues(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function uniqueNumbers(values: number[]): number[] {
  return Array.from(
    new Set(
      values.filter(value => Number.isFinite(value) && value > 0)
    )
  );
}

function normalizeTagName(value: string): string {
  return value
    .trim()
    .replace(/^#+/, '')
    .replace(/[^\p{L}\p{N}_]/gu, '')
    .slice(0, 32);
}

function createMediaDraftId(file: File): string {
  const randomPart =
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  return `${file.name}-${file.size}-${file.lastModified}-${randomPart}`;
}

export function useComposerDraft(props: Readonly<ComposerProps>, emit: DraftEvents) {
  const { t, locale } = useAppLocale();
  const pollDraft = ref<PostPollDraft | null>(null);
  const markdownEnabled = ref(false);
  const draftListOpen = ref(false);
  const savedDraftId = ref<number | null>(null);
  const restoredMediaIds = ref<number[]>([]);
  const restoredMentions = ref<{content: string; ids: number[]} | null>(null);

  const tweetContent = ref(props.initialDraft ?? '');
  const visibility = ref<V2PostVisibility>('public');
  const location = ref('');
  const tagInput = ref('');
  const manualTags = ref<string[]>([]);
  const mediaDrafts = ref<MediaDraft[]>([]);
  const preparingMedia = ref(false);
  const describingImage = ref<string | null>(null);
  const visionSuggestion = ref<{draftId:string;altText:string;tags:string[];selectedTags:string[]} | null>(null);
  const deletingDraftId = ref<string | null>(null);
  const mediaBusy = computed(() => props.isSubmitting || preparingMedia.value || deletingDraftId.value !== null);
  const writingOpen = ref(false);
  const writingDraft = ref('');
  let writingRevision = -1;
  let assistantApplied = false;
  const preferences = usePreferenceStore();
  const b13Upload = useB13MediaUpload();
  const app = useNuxtApp();
  const auth = authQueueFor(app);
  const draftRevision = auth.revision;
  let mediaScope = 0;
  let mediaUpload: AbortController | null = null;
  let stopAuth: (() => void) | undefined;
  watch(
    [
      () => preferences.isLoggedIn,
      () => preferences.preferences.user.id,
      () => preferences.preferences.authSession?.sessionId
    ],
    clearIdentityScope,
    { flush: 'sync' }
  );
  const selectedMentions = ref<MentionDraft[]>([]);
  const showMentionPicker = ref(false);
  const isDraggingMedia = ref(false);

  const characterCount = computed(
    () => markdownEnabled.value ? markdownBytes(tweetContent.value) : tweetContent.value.length
  );
  const bodyLimit = computed(() => markdownEnabled.value ? maxMarkdownBytes : MAX_CHARS);
  const markdownReady = computed(() => !markdownEnabled.value || validMarkdownBody(tweetContent.value));

  const contentHasValue = computed(
    () => tweetContent.value.trim().length > 0
  );

  const parsedTags = computed(() =>
    Array.from(
      tweetContent.value.matchAll(/#([\p{L}\p{N}_]+)/gu)
    )
      .map(match => normalizeTagName(match[1] ?? ''))
      .filter(Boolean)
  );

  const tagNames = computed(() =>
    uniqueValues([...parsedTags.value, ...manualTags.value]).slice(
      0,
      MAX_TAGS
    )
  );

  const activeMentions = computed(() =>
    selectedMentions.value.filter(mention =>
      tweetContent.value.includes(`@${mention.username}`)
    )
  );

  const mentionUserIds = computed(() =>
    uniqueNumbers([...(restoredMentions.value?.content === tweetContent.value ? restoredMentions.value.ids : []),
      ...activeMentions.value.map(item => item.userId)])
  );

  const isTweetDisabled = computed(() => {
    if (mediaBusy.value) return true;
    if (characterCount.value > bodyLimit.value || !markdownReady.value) return true;
    if (pollDraft.value && !postPollPayload(pollDraft.value)) return true;
    return !contentHasValue.value && mediaDrafts.value.length === 0 && restoredMediaIds.value.length === 0;
  });

  function updateVisibility(value: unknown): void {
    if (mediaBusy.value) return;
    if (
      value === 'public' ||
      value === 'followers' ||
      value === 'mentioned' ||
      value === 'private'
    ) {
      const scope = value === 'public' ? 'public' : 'post';
      if ((restoredMediaIds.value.length > 0 && (visibility.value === 'public') !== (value === 'public')) ||
          mediaDrafts.value.some(draft => draft.mediaId !== undefined && draft.accessScope !== scope)) {
        toast.error(t('media.attachmentScopeChanged'));
        return;
      }
      visibility.value = value;
    }
  }

  function mediaKind(file: File): MediaDraft['kind'] | null {
    if (file.type.startsWith('image/')) return 'image';
    if (file.type.startsWith('video/')) return 'video';
    return null;
  }

  function appendMediaFiles(files: File[]): void {
    if (mediaBusy.value) return;
    const availableSlots = MAX_MEDIA - mediaDrafts.value.length - restoredMediaIds.value.length;
    if (availableSlots <= 0) {
      toast.error(t('post.composer.mediaLimitTitle'), {
        description: t('post.composer.mediaLimitDescription', {
          count: 0
        })
      });
      return;
    }

    const accepted: MediaDraft[] = [];
    const rejected = files.filter(file => !mediaKind(file));

    for (const file of files) {
      const kind = mediaKind(file);
      if (!kind || accepted.length >= availableSlots) continue;
      accepted.push({
        id: createMediaDraftId(file),
        file,
        previewUrl: URL.createObjectURL(file),
        kind,
        altText: '',
        description: ''
      });
    }

    if (files.length > availableSlots) {
      toast.error(t('post.composer.mediaLimitTitle'), {
        description: t('post.composer.mediaLimitDescription', {
          count: availableSlots
        })
      });
    }

    if (rejected.length > 0) {
      toast.error(t('post.composer.mediaTypeTitle'), {
        description: t('post.composer.mediaTypeDescription')
      });
    }

    mediaDrafts.value = [...mediaDrafts.value, ...accepted];
  }

  function handleFileSelect(event: Event): void {
    const target = event.target as HTMLInputElement;
    appendMediaFiles(Array.from(target.files ?? []));
    target.value = '';
  }

  function handlePaste(event: ClipboardEvent): void {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    appendMediaFiles(files);
  }

  function handleDrop(event: DragEvent): void {
    event.preventDefault();
    isDraggingMedia.value = false;
    appendMediaFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  async function removeMedia(draft: MediaDraft): Promise<void> {
    if (mediaBusy.value) return;
    const scope = mediaScope;
    deletingDraftId.value = draft.id;
    try {
      if (draft.mediaId !== undefined && savedDraftId.value === null) await v2DeleteMedia(draft.mediaId);
      if (scope !== mediaScope) return;
      URL.revokeObjectURL(draft.previewUrl);
      mediaDrafts.value = mediaDrafts.value.filter(item => item.id !== draft.id);
    } catch (error) {
      if (scope !== mediaScope) return;
      const conflict = error instanceof Error && 'statusCode' in error && error.statusCode === 409;
      toast.error(t(conflict ? 'post.composer.mediaInUse' : 'post.composer.mediaDeleteFailed'));
    } finally {
      if (scope === mediaScope) deletingDraftId.value = null;
    }
  }

  function addManualTag(): void {
    const tag = normalizeTagName(tagInput.value);
    if (!tag) return;

    if (tagNames.value.includes(tag)) {
      toast.info(t('post.composer.duplicateTag'));
      tagInput.value = '';
      return;
    }

    if (tagNames.value.length >= MAX_TAGS) {
      toast.error(t('post.composer.tagLimitTitle'), {
        description: t('post.composer.tagLimitDescription', {
          count: MAX_TAGS
        })
      });
      return;
    }

    manualTags.value = [...manualTags.value, tag];
    tagInput.value = '';
  }

  function removeManualTag(tag: string): void {
    manualTags.value = manualTags.value.filter(
      item => item !== tag
    );
  }

  async function uploadMediaDraft(draft: MediaDraft, accessScope: 'public' | 'post', scope: number, signal: AbortSignal) {
    const alt = draft.altText.trim();
    if (draft.mediaId === undefined) {
      const body = new FormData();
      body.append('file', draft.file);
      if (accessScope === 'post') body.append('access_scope', 'post');
      if (alt) body.append('alt_text', alt);
      if (draft.description.trim()) body.append('description', draft.description.trim());
      const asset = b13Upload.isEnabled.value
        ? await b13Upload.uploadMediaFile({
            file: draft.file,
            accessScope,
            altText: alt || undefined,
            description: draft.description.trim() || undefined,
            signal
          })
        : await v2UploadMedia(body, signal);
      signal.throwIfAborted();
      if (scope !== mediaScope) throw new Error('Media draft changed');
      if (!Number.isSafeInteger(asset.media_id) || asset.media_id < 1 ||
          isPrivateMediaContent(asset.media_id, asset.public_url) !== (accessScope === 'post') ||
          (accessScope === 'post' && asset.thumbnail_url !== null)) {
        throw new Error(t('post.composePage.submitUnknownError'));
      }
      draft.mediaId = asset.media_id;
      draft.accessScope = accessScope;
      draft.uploadedAltText = alt;
    }
    if (draft.accessScope !== accessScope) throw new Error(t('media.attachmentScopeChanged'));
    return draft.mediaId;
  }

  async function suggestImageDetails(draft: MediaDraft) {
    if (mediaBusy.value || !preferences.isLoggedIn || auth.isIdentityChanging) return;
    const scope = mediaScope;
    const request = new AbortController();
    mediaUpload = request;
    preparingMedia.value = true;
    describingImage.value = draft.id;
    try {
      const id = await uploadMediaDraft(draft,visibility.value === 'public' ? 'public' : 'post',scope,request.signal);
      const result = await describeAiMedia(id,locale.value === 'en' ? 'en' : 'zh',request.signal);
      if (scope === mediaScope && !request.signal.aborted) {
        const tags = uniqueValues(result.tags.map(normalizeTagName));
        visionSuggestion.value = {draftId:draft.id,altText:result.alt_text,tags,selectedTags:[...tags]};
      }
    } catch {
      if (scope === mediaScope && !request.signal.aborted) toast.error(t('aiVision.unavailable'));
    } finally {
      if (mediaUpload === request) mediaUpload = null;
      if (scope === mediaScope) {
        preparingMedia.value = false;
        describingImage.value = null;
      }
    }
  }

  function applyImageDetails() {
    const suggestion = visionSuggestion.value;
    const draft = mediaDrafts.value.find(item => item.id === suggestion?.draftId);
    if (!suggestion || !draft || auth.isIdentityChanging || mediaBusy.value ||
        !suggestion.altText.trim() || !validImageAltText(suggestion.altText.trim())) return;
    draft.altText = suggestion.altText.trim();
    const additions = uniqueValues(suggestion.selectedTags.map(normalizeTagName))
      .filter(tag => !tagNames.value.includes(tag)).slice(0, MAX_TAGS - tagNames.value.length);
    manualTags.value.push(...additions);
    assistantApplied = true;
    visionSuggestion.value = null;
  }

  async function handleSubmit(purpose: 'publish' | 'save' = 'publish'): Promise<void> {
    if (mediaBusy.value || auth.isIdentityChanging || (purpose === 'publish' && isTweetDisabled.value)) return;
    if (purpose === 'save' && (props.replyTo || props.quoteTo || !preferences.isLoggedIn)) return;
    if (!markdownReady.value) return;
    const poll = postPollPayload(pollDraft.value);
    if (pollDraft.value && !poll) return;

    const draftContent = tweetContent.value;
    const markdown = markdownEnabled.value ? draftContent : undefined;
    const mediaIds = [...restoredMediaIds.value];
    const form: CreatePostFormVM = {
      ...(poll ? {poll} : {}),
      ...(markdown === undefined ? {} : {markdown}),
      content: markdown === undefined ? draftContent.trim() : markdownExcerpt(markdown),
      visibility: visibility.value,
      mediaIds,
      tagNames: tagNames.value,
      mentionUserIds: mentionUserIds.value,
      replyToPostId: props.replyTo?.id ?? null,
      repostOfPostId: null,
      quotedPostId: props.quoteTo?.id ?? null,
      location: location.value.trim() || undefined
    };

    const scope = mediaScope;
    const accessScope = form.visibility === 'public' ? 'public' : 'post';
    const upload = new AbortController();
    mediaUpload = upload;
    preparingMedia.value = true;
    try {
      for (const draft of mediaDrafts.value) {
        const mediaId = await uploadMediaDraft(draft,accessScope,scope,upload.signal);
        const alt = draft.altText.trim();
        if (draft.kind === 'image' && alt !== draft.uploadedAltText) {
          if (!validImageAltText(alt)) throw new Error(t('aiVision.invalidAlt'));
          await updateImageAltText(mediaId,alt,upload.signal);
          if (scope !== mediaScope) return;
          draft.uploadedAltText = alt;
        }
        mediaIds.push(mediaId);
      }
      if (purpose === 'save' || (savedDraftId.value !== null && !props.replyTo && !props.quoteTo)) {
        const payload: V2PostDraftInput = {group_id:null,content:markdown === undefined ? draftContent : markdownExcerpt(markdown),
          visibility:form.visibility,media_ids:mediaIds,tag_names:form.tagNames,mention_user_ids:form.mentionUserIds,
          location:form.location,poll,markdown};
        const saved = await app.runWithContext(() => v2SavePostDraft(payload,savedDraftId.value,upload.signal));
        if (scope !== mediaScope || upload.signal.aborted) return;
        savedDraftId.value = saved.draft_id;
        if (purpose === 'save') {
          toast.success(t('post.drafts.saved'));
          return;
        }
        await app.runWithContext(() => v2PublishPostDraft(saved.draft_id,upload.signal));
        if (scope !== mediaScope || upload.signal.aborted) return;
        reset();
        emit('draft-published');
      } else {
        emit('submit', form);
      }
    } catch (error) {
      if (scope !== mediaScope) return;
      toast.error(purpose === 'save' ? t('post.drafts.saveFailed') : t('post.composePage.publishFailed', {
        message: error instanceof Error ? error.message : t('post.composePage.submitUnknownError')
      }));
    } finally {
      if (mediaUpload === upload) mediaUpload = null;
      if (scope === mediaScope) preparingMedia.value = false;
    }
  }

  function resumeDraft(draft: V2PostDraft) {
    const { payload } = draft;
    if (payload.group_id !== null || mediaBusy.value || auth.isIdentityChanging) return;
    reset();
    savedDraftId.value = draft.draft_id;
    markdownEnabled.value = payload.markdown !== undefined;
    tweetContent.value = payload.markdown ?? payload.content;
    visibility.value = payload.visibility ?? 'public';
    location.value = payload.location ?? '';
    manualTags.value = [...(payload.tag_names ?? [])];
    restoredMediaIds.value = [...(payload.media_ids ?? [])];
    restoredMentions.value = {content:tweetContent.value,ids:[...(payload.mention_user_ids ?? [])]};
    pollDraft.value = payload.poll ? openPostPollDraft(payload.poll) : null;
  }

  function reset(): void {
    writingOpen.value = false;
    assistantApplied = false;
    tweetContent.value = '';
    visibility.value = 'public';
    location.value = '';
    tagInput.value = '';
    manualTags.value = [];
    pollDraft.value = null;
    markdownEnabled.value = false;
    selectedMentions.value = [];
    showMentionPicker.value = false;
    clearScope();
  }

  function clearIdentityScope(): void {
    writingOpen.value = false;
    writingDraft.value = '';
    pollDraft.value = null;
    draftListOpen.value = false;
    if (props.initialDraft || assistantApplied || savedDraftId.value !== null || markdownEnabled.value) reset();
    else clearScope();
  }

  function openWritingAssistant(): void {
    if (mediaBusy.value || !preferences.isLoggedIn || auth.isIdentityChanging) return;
    writingDraft.value = tweetContent.value;
    writingRevision = auth.revision;
    writingOpen.value = true;
  }

  function applyWritingDraft(text: string): void {
    if (!writingOpen.value || mediaBusy.value || !preferences.isLoggedIn || auth.isIdentityChanging ||
        auth.revision !== writingRevision || tweetContent.value !== writingDraft.value ||
        !text.trim() || text.length > MAX_CHARS) return;
    tweetContent.value = text;
    assistantApplied = true;
    writingOpen.value = false;
  }

  watch(writingOpen, open => { if (!open) writingDraft.value = ''; });
  watch([() => props.replyTo?.id, () => props.quoteTo?.id], () => {
    writingOpen.value = false;
    pollDraft.value = null;
    markdownEnabled.value = false;
    if (savedDraftId.value !== null) reset();
  }, { flush: 'sync' });

  function cancelMediaUpload(): void {
    mediaUpload?.abort();
    mediaUpload = null;
    preparingMedia.value = false;
    b13Upload.resetProgress();
  }

  function clearScope(): void {
    mediaScope++;
    mediaUpload?.abort();
    mediaUpload = null;
    preparingMedia.value = false;
    describingImage.value = null;
    visionSuggestion.value = null;
    deletingDraftId.value = null;
    savedDraftId.value = null;
    restoredMediaIds.value = [];
    restoredMentions.value = null;
    mediaDrafts.value.forEach(draft => {
      URL.revokeObjectURL(draft.previewUrl);
    });
    mediaDrafts.value = [];
    b13Upload.resetProgress();
  }

  onMounted(() => {
    if (props.initialDraft && (auth.isIdentityChanging || auth.revision !== draftRevision)) reset();
    stopAuth = auth.subscribe(clearIdentityScope);
  });
  onBeforeUnmount(() => {
    stopAuth?.();
    clearScope();
  });

  return {
    tweetContent, visibility, location, tagInput, manualTags, tagNames,
    activeMentions, selectedMentions, showMentionPicker, isDraggingMedia,
    mediaDrafts, mediaBusy, describingImage, preparingMedia, visionSuggestion,
    pollDraft, markdownEnabled, markdownReady, draftListOpen, savedDraftId,
    restoredMediaIds, characterCount, bodyLimit, isTweetDisabled, preferences,
    writingOpen, writingDraft, b13Upload,
    updateVisibility, appendMediaFiles, handleFileSelect, handlePaste,
    handleDrop, removeMedia, addManualTag, removeManualTag, suggestImageDetails,
    applyImageDetails, handleSubmit, resumeDraft, reset, openWritingAssistant,
    applyWritingDraft, cancelMediaUpload
  }
}

export type ComposerDraft = ReturnType<typeof useComposerDraft>;
