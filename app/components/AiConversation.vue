<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, useId, watch } from 'vue';
import { Bot, Check, Copy, Hash, History, Loader2, Plus, RefreshCw, Send, Trash2 } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { useCopyFeedback } from '@/composables/useCopyFeedback';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { writingApi } from '@/api/v2/ai-writing';
import { knowledgeApi, scopedKnowledgeApi, type KnowledgeScope } from '@/api/v2/ai-knowledge';
import { aiMessageBytes, aiMessageContent, aiMessageMaxBytes, citationTarget, createWritingController, initialWritingState } from '@/services/ai-writing-controller';
import type { GroupQuestionDraft, KnowledgeCitation } from '@/services/ai-writing-controller';
import { aiModelVersion, isAiReplyConfigRevision } from '@/utils/ai-model-version';
import { supportsKnowledgeDocuments } from '@/utils/b23-ai-reading';
import { authQueueFor } from '@/services/auth-request-queue';
import { aiPostLimit, canUseAiPost, stageAiPostDraft } from '@/utils/ai-post-draft';
import { takeDiscussionDraft } from '@/utils/ai-discussion-draft';
import AiSkillStatus from '@/components/AiSkillStatus.vue';
import AppEmptyState from '@/components/app/AppEmptyState.vue';

const props = defineProps<{ purpose: 'writing' | 'knowledge'; composerDraft?: string; knowledgeScope?: KnowledgeScope; knowledgeGroupId?: number; groupDraft?: GroupQuestionDraft }>();
const emit = defineEmits<{ applyDraft: [text: string]; draftTaken: [] }>();
const embedded = computed(() => props.composerDraft !== undefined);
const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const router = useRouter();
const label = (key: string) => t(`${props.purpose === 'knowledge' ? 'aiKnowledge' : 'aiWriting'}.${key}`);
const state = reactive(initialWritingState());
const documentSupport = props.knowledgeScope === 'group' &&
  supportsKnowledgeDocuments(useRuntimeConfig().public, useRequestURL().origin);
const controller = createWritingController(
  props.purpose === 'knowledge'
    ? (props.knowledgeScope ? scopedKnowledgeApi(props.knowledgeScope, props.knowledgeGroupId, documentSupport) : knowledgeApi)
    : writingApi, state, props.purpose,
  id => {
    if (routeConversation(route.query.conversation) === id) void updateLocation(null).catch(() => {});
  }
);
const writingModes = ['draft', 'polish', 'tags', 'summary'] as const;
const writingMode = ref<typeof writingModes[number]>('draft');
const { isCopied, markCopied, reset: resetCopyFeedback } = useCopyFeedback();
const instruction = computed(() => props.purpose === 'writing' && writingMode.value !== 'draft'
  ? label(`instructions.${writingMode.value}`)
  : undefined);
const messageBytes = computed(() => aiMessageBytes(aiMessageContent(state.draft, instruction.value)));
const messageTooLong = computed(() => messageBytes.value > aiMessageMaxBytes);
const messageCounterId = useId();
const inputLabel = computed(() => props.purpose === 'writing' && writingMode.value !== 'draft'
  ? label('sourcePlaceholder')
  : label('placeholder'));
const deleteOpen = ref(false);
const historyOpen = ref(false);
const titleExpanded = ref(false);
const searchExpanded = ref(false);
const showTitleField = computed(() => !state.id && (titleExpanded.value || state.titleDraft.trim().length > 0));
const showSearchField = computed(() => props.purpose === 'knowledge' && (searchExpanded.value || state.searchPhrase.trim().length > 0));
const closed = ref(false);
const app = useNuxtApp();
const auth = authQueueFor(app);
const discussionPrefilled = ref(false);
const openingComposer = ref(false);
const editingPost = ref(false);
const postText = ref('');

function shortenWithAI(text: string) {
  if (closed.value || auth.isIdentityChanging || openingComposer.value) return;
  if (controller.prefillShortening(text,t('aiWriting.shortenPrompt'))) writingMode.value = 'draft';
}

function editLongReply(text: string) {
  if (props.purpose !== 'writing' || closed.value || state.busy || auth.isIdentityChanging || openingComposer.value) return;
  postText.value = text;
  editingPost.value = true;
}

function closePostEditor() {
  editingPost.value = false;
  postText.value = '';
}

watch(() => state.id, closePostEditor);
const messageList = ref<HTMLElement | null>(null);
let unsubscribe: (() => void) | undefined;
let pendingRestore = false;
const lastUser = computed(() => state.messages.at(-1)?.role === 'user');
const errorText = computed(() => state.error === 'quota'
  ? t(state.quotaRetry ? 'aiGroupDraft.quotaRetry' : 'aiGroupDraft.quota', {seconds: state.quotaRetry})
  : state.error === 'discussion-changed' ? t('aiWriting.discussionChanged')
  : state.error === 'title-too-long' ? t('aiWriting.conversationTitleTooLong')
  : state.error ? label(`errors.${state.error}`) : '');
function citationId(source: KnowledgeCitation): number {
  return source.kind === 'group_knowledge_doc' ? source.doc_id : source.id;
}
function citationHref(source: KnowledgeCitation): string | null {
  const target = citationTarget(source);
  if (!target) return null;
  if (target.kind === 'terms') return target.href;
  if (target.kind === 'group') {
    return localePath({
      path: '/groups/posts',
      query: {
        group: target.groupId,
        post: target.postId,
        ...(props.knowledgeScope === 'group' ? {} : { source: 'knowledge' }),
        ...(target.commentId === undefined ? {} : {comments:'1',comment:target.commentId}),
      },
    });
  }
  return localePath({
    path: `/tweet/${target.id}`,
    ...(source.kind === 'comment' ? {query:{comment:source.id}} : {}),
  });
}
function suspendGroup() {
  const saved = controller.suspendGroup();
  if (saved) closeSession();
  return saved;
}
defineExpose({ suspendGroup });

function closeSession() {
  closePostEditor();
  controller.close();
  pendingRestore = false;
  historyOpen.value = false;
  deleteOpen.value = false;
  closed.value = true;
  resetCopyFeedback();
}

async function copyReply(text: string, messageId?: number | string): Promise<void> {
  if (closed.value || auth.isIdentityChanging) return;
  const revision = auth.revision;
  try {
    await navigator.clipboard.writeText(text);
    if (revision === auth.revision && !closed.value) {
      if (messageId !== undefined) markCopied(`reply:${messageId}`);
      toast.success(t('aiWriting.replyCopied'));
    }
  } catch {
    if (revision === auth.revision && !closed.value) toast.error(t('aiWriting.copyFailed'));
  }
}

async function useAsPost(text: string): Promise<void> {
  if (props.purpose !== 'writing' || closed.value || auth.isIdentityChanging || openingComposer.value || !canUseAiPost(text)) return;
  if (embedded.value) {
    closePostEditor();
    emit('applyDraft', text);
    return;
  }
  openingComposer.value = true;
  const cancel = stageAiPostDraft(app, auth.revision, text);
  try {
    if (await router.push(localePath('/meow'))) cancel();
    if (router.currentRoute.value.path !== localePath('/meow')) cancel();
  } catch {
    cancel();
    if (!closed.value) toast.error(t('aiWriting.composerFailed'));
  } finally {
    openingComposer.value = false;
  }
}
function routeConversation(value: unknown): string | null {
  return typeof value === 'string' && value.trim() === value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}
async function updateLocation(id: string | null) {
  if (embedded.value || closed.value || route.query.conversation === (id ?? undefined)) return;
  if (id !== null && !routeConversation(id)) return;
  const query = {...route.query};
  if (id) query.conversation = id;
  else delete query.conversation;
  await router.replace({path: route.path, query, hash: route.hash});
}
async function restoreLocation() {
  if (embedded.value || closed.value) return;
  const raw = route.query.conversation;
  const id = routeConversation(raw);
  if (state.busy && state.id !== id) { pendingRestore = true; return; }
  pendingRestore = false;
  if (state.id === id) return;
  if (state.id) controller.reset();
  if (id) await controller.select(id, () => route.query.conversation === raw);
}
async function selectHistory(id: string) {
  const path = route.fullPath;
  await controller.select(id, () => path === route.fullPath);
  if (!closed.value && state.id === id && path === route.fullPath) await updateLocation(id);
}
function openHistory() {
  if (props.knowledgeScope === 'group') void controller.loadHistory();
  historyOpen.value = true;
}
async function startNew() {
  controller.reset();
  if (!state.busy) discussionPrefilled.value = false;
  if (!state.id) await updateLocation(null);
}
onMounted(() => {
  unsubscribe = auth.subscribe(closeSession);
  if (auth.isIdentityChanging) closeSession();
  else {
    if (embedded.value) {
      state.draft = props.composerDraft ?? '';
      if (state.draft.trim()) writingMode.value = 'polish';
    } else if (props.purpose === 'writing' && !routeConversation(route.query.conversation)) {
      const draft = takeDiscussionDraft(app, auth.revision);
      if (draft) {
        controller.prefillDiscussion(draft);
        writingMode.value = 'summary';
        discussionPrefilled.value = true;
      }
    }
    if (props.knowledgeScope !== 'group') void controller.loadHistory();
    void controller.loadAvailability();
    const raw = route.query.conversation;
    const restored = props.groupDraft && controller.resumeGroup(
      props.groupDraft, routeConversation(raw), () => !closed.value && route.query.conversation === raw
    );
    if (props.groupDraft) emit('draftTaken');
    if (!restored) void restoreLocation();
  }
});
watch(() => route.query.conversation, () => { void restoreLocation(); });
watch(() => state.busy, busy => { if (!busy && pendingRestore) void restoreLocation(); });
watch([() => state.id, () => state.messages.at(-1)?.message_id], () => {
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight;
}, { flush: 'post' });
onBeforeUnmount(() => {
  unsubscribe?.();
  closeSession();
});
async function confirmDelete() {
  deleteOpen.value = false;
  const path = route.fullPath;
  await controller.remove();
  if (!state.id && !state.error) {
    if (path === route.fullPath) await updateLocation(null);
    if (props.knowledgeScope !== 'group') await controller.loadHistory();
  }
}
async function submit() {
  const path = route.fullPath;
  let attemptedId = state.id;
  let locationUpdate: Promise<void> | undefined;
  await controller.send(instruction.value, id => {
    attemptedId = id;
    if (path === route.fullPath) locationUpdate = updateLocation(id).catch(() => {});
  });
  await locationUpdate;
  if (!state.id && state.error === 'conversation-missing' &&
      attemptedId && routeConversation(route.query.conversation) === attemptedId) {
    await updateLocation(null);
  }
  if (!state.error && props.knowledgeScope !== 'group') await controller.loadHistory();
}
</script>

<template>
  <p v-if="closed" role="status" class="mx-auto max-w-4xl px-4 py-5 text-muted-foreground">{{ t('visibility.sessionChanged') }}</p>
  <div v-else class="mx-auto flex max-w-4xl flex-col gap-3 px-3 py-4 sm:px-6 sm:py-5">
    <header class="flex flex-wrap items-center justify-between gap-3" :class="{ 'pr-7': embedded }">
      <div class="min-w-0 space-y-1">
        <div class="flex items-center gap-2.5">
          <span class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/50 text-primary">
            <Bot class="size-4" aria-hidden="true" />
          </span>
          <h1 class="truncate text-lg font-semibold tracking-tight text-foreground sm:text-xl">{{ label('title') }}</h1>
          <span
            class="size-2 shrink-0 rounded-full"
            :class="state.availability === 'enabled' ? 'bg-emerald-500' : state.availability === 'loading' ? 'bg-amber-500 animate-pulse' : 'bg-muted-foreground/40'"
            aria-hidden="true"
          />
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground [&_p]:text-xs [&_span.mt-1]:mt-0 [&_span.mt-1]:ml-2 [&_span.mt-1]:inline">
          <AiSkillStatus :availability="state.availability" :skill="state.skill" :model-config-revision="state.modelConfigRevision" />
          <p v-if="embedded">{{ t('aiWriting.composerSource') }}</p>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        <Button
          v-if="state.availability === 'unconfigured' || state.availability === 'unknown'"
          variant="default"
          size="sm"
          class="h-8 px-3 text-xs"
          as-child
        >
          <NuxtLink :to="localePath('/account/ai-provider')">{{ t('aiUserProvider.title') }}</NuxtLink>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          class="size-8 text-muted-foreground hover:text-foreground"
          :aria-label="t('aiAvailability.refresh')"
          :title="t('aiAvailability.refresh')"
          :disabled="state.busy || state.availability === 'loading'"
          @click="controller.loadAvailability()"
        >
          <RefreshCw :class="['size-4', { 'animate-spin': state.availability === 'loading' }]" aria-hidden="true" />
        </Button>
        <Button variant="outline" size="icon" class="size-8" :aria-label="label('history')" :title="label('history')" :disabled="state.busy" @click="openHistory">
          <History class="size-4" aria-hidden="true" />
        </Button>
        <Button variant="outline" size="icon" class="size-8" :aria-label="label('new')" :title="label('new')" :disabled="state.busy" @click="startNew">
          <Plus class="size-4" aria-hidden="true" />
        </Button>
        <Button v-if="state.id" variant="outline" size="icon" class="size-8 text-muted-foreground hover:text-destructive" :aria-label="t('common.delete')" :title="t('common.delete')" :disabled="state.busy" @click="deleteOpen = true">
          <Trash2 class="size-4" aria-hidden="true" />
        </Button>
      </div>
    </header>
    <section class="flex min-h-[28rem] min-w-0 flex-col overflow-hidden rounded-2xl border border-border/80 bg-card/70 text-card-foreground shadow-xs sm:min-h-[calc(100dvh-13.5rem)]" :aria-label="label('title')">
      <div
        ref="messageList"
        :class="[
          'min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6',
          !state.messages.length && !state.preview ? 'flex flex-col items-center justify-center' : 'space-y-5'
        ]"
        aria-live="polite"
      >
        <Button v-if="state.hasOlderMessages" variant="ghost" size="sm" class="w-full rounded-md text-xs text-muted-foreground" :disabled="state.busy || state.savedReplyPending" @click="controller.loadOlderMessages()">
          {{ t('chat.directMessage.loadOlder') }}
        </Button>
        <MotionSkeletonSwap v-if="!state.messages.length && !state.preview">
          <div v-if="purpose === 'knowledge' && (state.availability === 'loading' || state.busy)" aria-busy="true" class="grid justify-items-center gap-3 py-6">
            <Skeleton class="size-12 rounded-2xl" />
            <Skeleton class="h-4 w-44 rounded-md" />
          </div>
          <div v-else class="flex max-w-md flex-col items-center text-center">
            <div class="mb-4 flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-muted/45 text-foreground/80" aria-hidden="true">
              <Bot class="size-5" :stroke-width="1.75" />
            </div>
            <h2 class="text-lg font-semibold tracking-tight text-foreground">{{ label('empty') }}</h2>
            <p class="mt-1.5 text-xs leading-relaxed text-muted-foreground sm:text-sm">{{ label('description') }}</p>
            <div v-if="purpose === 'writing'" class="mt-5 flex flex-wrap items-center justify-center gap-1.5">
              <button
                v-for="mode in writingModes"
                :key="mode"
                type="button"
                class="rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors"
                :class="writingMode === mode ? 'border-foreground/25 bg-accent text-foreground shadow-xs' : 'border-border/70 bg-background/60 text-muted-foreground hover:border-border hover:text-foreground'"
                @click="writingMode = mode"
              >
                {{ label(`modes.${mode}`) }}
              </button>
            </div>
          </div>
        </MotionSkeletonSwap>
        <div v-for="message in state.messages" :key="message.message_id" class="flex gap-3" :class="message.role === 'user' ? 'justify-end' : 'justify-start'">
          <div v-if="message.role !== 'user'" class="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Bot class="size-4" />
          </div>
          <div
            class="max-w-[85%] px-4 py-3 sm:max-w-[75%]"
            :class="message.role === 'user'
              ? 'rounded-2xl rounded-br-md bg-primary text-primary-foreground dark:bg-primary/20 dark:text-foreground'
              : 'rounded-2xl rounded-bl-md bg-secondary/65'"
          >
            <div class="mb-1 text-xs font-medium opacity-70">{{ message.role === 'user' ? label('you') : label('assistant') }}</div>
            <p class="whitespace-pre-wrap break-words text-sm leading-relaxed">{{ message.content }}</p>
            <div v-if="message.role === 'assistant' && message.content.trim()" class="mt-2.5 flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="icon" class="size-8 text-muted-foreground hover:text-foreground" :aria-label="t('aiWriting.copyReply')" :title="t('aiWriting.copyReply')" @click="copyReply(message.content, message.message_id)">
                <span class="stateful-btn-stack">
                  <span class="stateful-btn-layer" :data-active="isCopied(`reply:${message.message_id}`) ? 'false' : 'true'" :aria-hidden="isCopied(`reply:${message.message_id}`)">
                    <Copy class="size-4" aria-hidden="true" />
                  </span>
                  <span class="stateful-btn-layer" :data-active="isCopied(`reply:${message.message_id}`) ? 'true' : 'false'" :aria-hidden="!isCopied(`reply:${message.message_id}`)">
                    <Check class="size-4 text-emerald-500" aria-hidden="true" />
                  </span>
                </span>
              </Button>
              <Button
                v-if="purpose === 'writing' && message.content.length <= aiPostLimit"
                variant="secondary"
                size="sm"
                class="h-7 rounded-md px-2.5 text-xs"
                :disabled="openingComposer"
                @click="useAsPost(message.content)"
              >{{ t(embedded ? 'aiWriting.applyToComposer' : 'aiWriting.useAsPost') }}</Button>
              <Button
                v-if="purpose === 'writing' && message.content.length > aiPostLimit"
                variant="secondary"
                size="sm"
                class="h-7 rounded-md px-2.5 text-xs"
                :title="state.draft ? t('aiWriting.keepInput') : t('aiWriting.shortenPrompt')"
                :disabled="openingComposer || state.busy || !!state.draft"
                @click="shortenWithAI(message.content)"
              >{{ t('aiWriting.shorten') }}</Button>
              <Button
                v-if="purpose === 'writing' && message.content.length > aiPostLimit"
                variant="secondary"
                size="sm"
                class="h-7 rounded-md px-2.5 text-xs"
                :disabled="openingComposer || state.busy"
                @click="editLongReply(message.content)"
              >{{ t('aiWriting.editPost') }}</Button>
            </div>
            <p v-if="aiModelVersion(message.role, message.model_version)" class="mt-2 break-all text-[11px] text-muted-foreground">
              {{ t('aiModelVersion') }} · {{ message.model_version }}
            </p>
            <p v-if="isAiReplyConfigRevision(message.role, message.config_revision)" class="text-[11px] text-muted-foreground">
              {{ t('aiReplyConfigRevision', { revision: message.config_revision }) }}
            </p>
            <div v-if="message.citations?.length" class="mt-3 pt-2 text-xs">
              <p class="mb-1.5 font-medium text-muted-foreground">{{ label('sources') }}</p>
              <ul class="flex flex-wrap gap-1.5">
                <li v-for="source in message.citations" :key="`${source.kind}-${citationId(source)}`">
                  <span v-if="source.kind === 'group_knowledge_doc'" class="inline-flex rounded-md border border-border/60 bg-card px-2 py-0.5 text-xs text-muted-foreground">
                    {{ t('aiKnowledge.documentRevision', { id: source.doc_id, revision: source.revision }) }}
                  </span>
                  <NuxtLink v-else-if="citationHref(source)" class="inline-flex rounded-md border border-border/60 bg-card px-2 py-0.5 text-xs transition-colors hover:bg-accent" :to="citationHref(source) || ''">{{ label(source.kind) }} #{{ citationId(source) }}</NuxtLink>
                  <span v-else class="inline-flex rounded-md border border-border/60 bg-card px-2 py-0.5 text-xs text-muted-foreground">{{ label(source.kind) }} #{{ citationId(source) }}</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>
      <p v-if="state.preview" class="max-h-40 overflow-y-auto whitespace-pre-wrap break-words bg-secondary/40 px-4 py-3 text-sm leading-relaxed sm:px-6">{{ state.preview }}<span aria-hidden="true" class="w3-cursor" /></p>
      <div class="shrink-0 px-3 pb-3 pt-1 sm:px-5 sm:pb-4">
        <p v-if="state.insufficientEvidence" role="status" class="mb-3 text-sm text-muted-foreground">{{ label('insufficientEvidence') }}</p>
        <p v-if="state.error === 'generation-stopped'" role="status" class="mb-3 text-sm text-muted-foreground">{{ errorText }}</p>
        <p v-else-if="state.error && !(state.error === 'history' && state.availability !== 'enabled' && state.availability !== 'loading')" role="alert" class="mb-3 text-sm text-destructive">{{ errorText }}</p>
        <div v-if="state.refreshRequired || lastUser || (purpose === 'knowledge' && state.id)" class="mb-3 flex flex-wrap gap-2">
          <Button v-if="state.refreshRequired || (purpose === 'knowledge' && state.id)" variant="secondary" size="sm" :disabled="state.busy" @click="controller.retry(false)">{{ label(purpose === 'knowledge' ? 'recheckSources' : 'refreshState') }}</Button>
          <Button v-if="lastUser && !state.savedReplyPending" variant="secondary" size="sm" :disabled="state.busy || state.availability !== 'enabled'" @click="controller.retry()">{{ label('retry') }}</Button>
        </div>
        <div class="rounded-2xl border border-border/80 bg-background/95 p-3 shadow-xs transition-[border-color,box-shadow] focus-within:border-ring/70 focus-within:ring-2 focus-within:ring-ring/15 dark:bg-zinc-900/90">
          <form class="space-y-2.5" @submit.prevent="submit">
            <div v-if="showTitleField" class="grid gap-1.5">
              <Label :for="`${messageCounterId}-title`" class="text-xs text-muted-foreground">
                {{ t('aiWriting.conversationTitle') }}
              </Label>
              <Input
                :id="`${messageCounterId}-title`"
                v-model="state.titleDraft"
                type="text"
                maxlength="200"
                :disabled="state.busy"
                class="h-9"
              />
            </div>
            <div v-if="showSearchField" class="space-y-1.5">
              <label for="knowledge-search-phrase" class="text-xs font-medium text-muted-foreground">{{ label('searchLabel') }}</label>
              <Textarea id="knowledge-search-phrase" v-model="state.searchPhrase" :disabled="state.busy" :placeholder="label('searchPlaceholder')" :aria-describedby="'knowledge-search-hint'" rows="1" class="min-h-9" />
              <p id="knowledge-search-hint" class="text-xs text-muted-foreground">{{ label('searchHint') }}</p>
            </div>
            <p v-if="discussionPrefilled && !state.id && state.draft && writingMode === 'summary'" class="text-xs text-muted-foreground">
              {{ t('aiWriting.discussionPrefilled') }}
            </p>
            <Textarea
              v-model="state.draft"
              :disabled="state.busy"
              :placeholder="inputLabel"
              :aria-label="inputLabel"
              :aria-invalid="messageTooLong"
              :aria-describedby="messageCounterId"
              rows="2"
              class="min-h-[52px] resize-none border-0 bg-transparent px-1 py-1 shadow-none focus-visible:ring-0 dark:bg-transparent"
              @keydown.meta.enter.prevent="submit"
              @keydown.ctrl.enter.prevent="submit"
            />
            <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <Select v-if="purpose !== 'knowledge'" v-model="writingMode" :disabled="state.busy">
                  <SelectTrigger :id="`${messageCounterId}-writing-mode`" class="h-8 w-auto gap-1.5 border-border/60 bg-transparent px-2.5 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="mode in writingModes" :key="mode" :value="mode">
                      {{ label(`modes.${mode}`) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  v-if="purpose === 'knowledge'"
                  type="button"
                  :variant="showSearchField ? 'secondary' : 'ghost'"
                  size="sm"
                  :disabled="state.busy"
                  :aria-expanded="showSearchField"
                  class="h-8 gap-1.5 px-2.5 text-xs"
                  @click="searchExpanded = !searchExpanded"
                >
                  <Hash class="h-3.5 w-3.5" />{{ label('searchLabel') }}
                </Button>
                <Button
                  v-if="!state.id"
                  type="button"
                  :variant="showTitleField ? 'secondary' : 'ghost'"
                  size="sm"
                  :disabled="state.busy"
                  :aria-expanded="showTitleField"
                  class="h-8 gap-1.5 px-2.5 text-xs"
                  @click="titleExpanded = !titleExpanded"
                >
                  <Plus class="h-3.5 w-3.5" />{{ t('aiWriting.conversationTitle') }}
                </Button>
                <label
                  v-if="state.skill?.explicitSelection && state.skill.enabled"
                  :for="`${messageCounterId}-explicit-skill`"
                  class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border/60 px-2.5 text-xs font-medium transition-colors"
                  :class="state.explicitSkill ? 'bg-accent text-accent-foreground' : 'bg-transparent text-muted-foreground hover:text-foreground'"
                >
                  <Checkbox
                    :id="`${messageCounterId}-explicit-skill`"
                    :model-value="state.explicitSkill"
                    :disabled="state.busy || state.availability !== 'enabled'"
                    @update:model-value="v => state.explicitSkill = v === true"
                  />
                  <span>{{ t('aiAvailability.selectExplicitly') }}</span>
                </label>
              </div>
              <div class="flex items-center gap-2">
                <p :id="messageCounterId" class="text-[11px] tabular-nums" :class="messageTooLong ? 'text-destructive' : 'text-muted-foreground/70'">
                  {{ t('aiWriting.messageBytes', { bytes: messageBytes, limit: aiMessageMaxBytes }) }}
                </p>
                <Button v-if="state.generating" type="button" variant="outline" size="sm" @click="controller.stopGeneration()">{{ label('stopGeneration') }}</Button>
                <Button type="submit" size="icon" class="size-8 rounded-lg" :disabled="state.busy || state.refreshRequired || state.availability !== 'enabled' || messageBytes === 0 || messageTooLong"><Loader2 v-if="state.busy" class="h-4 w-4 animate-spin" /><Send v-else class="h-4 w-4" /><span class="sr-only">{{ label('send') }}</span></Button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </section>

    <Dialog :open="editingPost" @update:open="!$event && closePostEditor()">
      <DialogContent class="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{{ t('aiWriting.editPost') }}</DialogTitle>
          <DialogDescription>{{ t('aiWriting.postTooLong') }}</DialogDescription>
        </DialogHeader>
        <div class="space-y-2">
          <Label :for="`${messageCounterId}-post`">{{ t('aiWriting.postDraft') }}</Label>
          <Textarea
            :id="`${messageCounterId}-post`"
            v-model="postText"
            class="min-h-36 max-h-[38dvh] overflow-y-auto"
            :disabled="openingComposer"
            :aria-invalid="postText.length > aiPostLimit"
            :aria-describedby="`${messageCounterId}-post-limit`"
          />
          <p :id="`${messageCounterId}-post-limit`" role="status" class="text-right text-xs tabular-nums"
             :class="postText.length > aiPostLimit ? 'text-destructive' : 'text-muted-foreground'">
            {{ postText.length }} / {{ aiPostLimit }}
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" @click="closePostEditor">{{ t('common.cancel') }}</Button>
          <Button type="button" :disabled="openingComposer || !canUseAiPost(postText)" @click="useAsPost(postText)">
            {{ t(embedded ? 'aiWriting.applyToComposer' : 'aiWriting.useAsPost') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="historyOpen">
      <DialogContent class="max-w-md">
        <DialogHeader>
          <div class="flex items-center justify-between gap-2 pr-6">
            <DialogTitle class="flex items-center gap-2 text-base font-semibold">
              <History class="h-4 w-4 text-muted-foreground" />{{ label('history') }}
            </DialogTitle>
            <Button variant="ghost" size="sm" class="h-7 px-2.5 text-xs" :disabled="state.historyBusy" @click="controller.loadHistory()">{{ t('common.refresh') }}</Button>
          </div>
        </DialogHeader>
        <div v-if="!state.history.length && !state.historyBusy" class="py-4">
          <AppEmptyState :title="label('historyEmpty')" compact />
        </div>
        <ul v-else class="max-h-[55vh] space-y-1 overflow-y-auto pr-1">
          <li v-for="item in state.history" :key="item.conversation_id">
            <button
              type="button"
              :disabled="state.busy"
              :aria-current="state.id === item.conversation_id ? 'true' : undefined"
              class="w-full cursor-pointer rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-accent aria-[current=true]:bg-accent aria-[current=true]:font-medium"
              @click="selectHistory(item.conversation_id); historyOpen = false"
            >
              <span class="block truncate font-medium">{{ item.title || label('untitled') }}</span>
              <span class="block truncate text-xs text-muted-foreground">{{ item.updated_at || item.conversation_id }}</span>
            </button>
          </li>
        </ul>
        <Button v-if="state.historyCursor" variant="outline" size="sm" class="w-full text-xs" :disabled="state.historyBusy" @click="controller.loadHistory(false)">{{ t('common.loadMore') }}</Button>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="deleteOpen">
      <DialogContent><DialogHeader><DialogTitle>{{ label('deleteTitle') }}</DialogTitle><DialogDescription>{{ label('deleteDescription') }}</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" @click="deleteOpen = false">{{ t('common.cancel') }}</Button><Button variant="destructive" @click="confirmDelete">{{ t('common.delete') }}</Button></DialogFooter></DialogContent>
    </Dialog>
  </div>
</template>
