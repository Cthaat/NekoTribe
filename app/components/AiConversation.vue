<!--
  通用 AI 对话工作区组件：同时承载“AI 写作助手（writing）”与“AI 知识问答（knowledge）”两种场景，
  支持独立页面（带 URL ?conversation=<uuid> 双向同步与历史会话恢复）以及发帖编辑器内嵌模式（composerDraft）。
  通过 createWritingController 管理流式生成、历史分页、来源引用跳转、配额/错误恢复，
  并在认证身份切换时立即关闭会话以阻断跨账号上下文泄漏。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, useId, watch } from 'vue';
import { Bot, Check, Copy, Hash, History, Loader2, Plus, Send, Trash2 } from 'lucide-vue-next';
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
import type { KnowledgeCitation } from '@/services/ai-writing-controller';
import { aiModelVersion, isAiReplyConfigRevision } from '@/utils/ai-model-version';
import { authQueueFor } from '@/services/auth-request-queue';
import { stageAiPostDraft } from '@/utils/ai-post-draft';
import { takeDiscussionDraft } from '@/utils/ai-discussion-draft';
import AiSkillStatus from '@/components/AiSkillStatus.vue';
import AppEmptyState from '@/components/app/AppEmptyState.vue';

/**
 * 组件入参：
 * - purpose: 'writing' 启用写作模式指令与“用作帖子”能力，'knowledge' 启用检索词与引用来源解析
 * - composerDraft: 传入时进入内嵌发帖助手模式（禁用 URL 会话同步，应用草稿改由 applyDraft 事件回传）
 * - knowledgeScope / knowledgeGroupId: 知识问答限定范围（如群组知识库）
 */
const props = defineProps<{ purpose: 'writing' | 'knowledge'; composerDraft?: string; knowledgeScope?: KnowledgeScope; knowledgeGroupId?: number }>();
const emit = defineEmits<{ applyDraft: [text: string] }>();
/** 是否作为发帖编辑器内嵌弹窗运行（由 composerDraft prop 是否显式传入决定） */
const embedded = computed(() => props.composerDraft !== undefined);
const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const router = useRouter();
/** 根据当前 purpose 动态拼接 i18n 命名空间（aiKnowledge / aiWriting） */
const label = (key: string) => t(`${props.purpose === 'knowledge' ? 'aiKnowledge' : 'aiWriting'}.${key}`);
const state = reactive(initialWritingState());
// 按用途与知识库作用域创建对应的对话控制器；当后端判定会话失效时自动清理 URL 中的 conversation 参数
const controller = createWritingController(
  props.purpose === 'knowledge'
    ? (props.knowledgeScope ? scopedKnowledgeApi(props.knowledgeScope, props.knowledgeGroupId) : knowledgeApi)
    : writingApi, state, props.purpose,
  id => {
    if (routeConversation(route.query.conversation) === id) void updateLocation(null).catch(() => {});
  }
);
// 写作模式选项（初稿、润色、标签、摘要）；非 draft 模式会拼接前置系统指令一并计入字节上限
const writingModes = ['draft', 'polish', 'tags', 'summary'] as const;
const writingMode = ref<typeof writingModes[number]>('draft');
const { isCopied, markCopied, reset: resetCopyFeedback } = useCopyFeedback();
const instruction = computed(() => props.purpose === 'writing' && writingMode.value !== 'draft'
  ? label(`instructions.${writingMode.value}`)
  : undefined);
// 实时统计包含前置指令在内的 UTF-8 字节长度，防止超出后端单条消息限制
const messageBytes = computed(() => aiMessageBytes(aiMessageContent(state.draft, instruction.value)));
const messageTooLong = computed(() => messageBytes.value > aiMessageMaxBytes);
const messageCounterId = useId();
const inputLabel = computed(() => props.purpose === 'writing' && writingMode.value !== 'draft'
  ? label('sourcePlaceholder')
  : label('placeholder'));
// 弹窗与可选输入栏（自定义标题、知识库检索短语）的展开状态及会话关闭标志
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
const messageList = ref<HTMLElement | null>(null);
let unsubscribe: (() => void) | undefined;
// 当路由切换目标会话时若控制器正忙，先置位待恢复标志，待 busy 解除后再恢复对应会话
let pendingRestore = false;
/** 最后一条消息是否为用户消息（用于判断是否可触发“重新生成/重试”操作） */
const lastUser = computed(() => state.messages.at(-1)?.role === 'user');
/** 将控制器内部错误码映射为面向用户的本地化错误文案（含限流重试秒数） */
const errorText = computed(() => state.error === 'quota'
  ? t(state.quotaRetry ? 'aiGroupDraft.quotaRetry' : 'aiGroupDraft.quota', {seconds: state.quotaRetry})
  : state.error === 'title-too-long' ? t('aiWriting.conversationTitleTooLong')
  : state.error ? label(`errors.${state.error}`) : '');
/** 提取引用条目的展示编号（群组文档使用 doc_id，其余实体使用 id） */
function citationId(source: KnowledgeCitation): number {
  return source.kind === 'group_knowledge_doc' ? source.doc_id : source.id;
}
/** 将知识库引用对象解析为可跳转的站内路由（支持条款页、群组帖子/评论、主站帖子/评论） */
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
/** 会话失效或账号切换时关闭控制器、复位弹窗与复制状态，并渲染会话已变更提示 */
function closeSession() {
  controller.close();
  deleteOpen.value = false;
  closed.value = true;
  resetCopyFeedback();
}

/** 复制助手回复到剪贴板，并在认证代际一致时触发按钮勾选反馈与 toast */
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

/**
 * 将不超过 280 字的 AI 写作回复应用为帖子内容：
 * - 内嵌模式直接 emit('applyDraft') 回填宿主编辑器
 * - 独立页面模式先暂存草稿至当前认证代际，再跳转到 /meow；导航取消或失败时立即撤回暂存
 */
async function useAsPost(text: string): Promise<void> {
  if (closed.value || auth.isIdentityChanging || openingComposer.value || !text.trim() || text.length > 280) return;
  if (embedded.value) {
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
/** 校验并规范化 URL query 中的 conversation 参数，仅接受合法 UUIDv4 */
function routeConversation(value: unknown): string | null {
  return typeof value === 'string' && value.trim() === value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}
/** 以 router.replace 同步当前会话 ID 到 URL query（内嵌模式与关闭态跳过） */
async function updateLocation(id: string | null) {
  if (embedded.value || closed.value || route.query.conversation === (id ?? undefined)) return;
  if (id !== null && !routeConversation(id)) return;
  const query = {...route.query};
  if (id) query.conversation = id;
  else delete query.conversation;
  await router.replace({path: route.path, query, hash: route.hash});
}
/** 根据 URL ?conversation 参数恢复对应历史会话；若当前有生成任务进行中则延迟至空闲后执行 */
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
/** 从历史会话弹窗中切换会话，并在路由未发生跳转时同步 URL 参数 */
async function selectHistory(id: string) {
  const path = route.fullPath;
  await controller.select(id, () => path === route.fullPath);
  if (state.id === id && path === route.fullPath) await updateLocation(id);
}
/** 重置控制器开启新对话，同时移除 URL 中的旧会话 ID */
async function startNew() {
  controller.reset();
  if (!state.id) await updateLocation(null);
}
onMounted(() => {
  unsubscribe = auth.subscribe(closeSession);
  if (auth.isIdentityChanging) closeSession();
  else {
    // 预填草稿优先级：内嵌模式读取 composerDraft 并切至润色；独立写作页若无历史会话则消费讨论区暂存草稿并切至摘要
    if (embedded.value) {
      state.draft = props.composerDraft ?? '';
      if (state.draft.trim()) writingMode.value = 'polish';
    } else if (props.purpose === 'writing' && !routeConversation(route.query.conversation)) {
      const draft = takeDiscussionDraft(app, auth.revision);
      if (draft) {
        state.draft = draft;
        writingMode.value = 'summary';
        discussionPrefilled.value = true;
      }
    }
    void controller.loadHistory();
    void controller.loadAvailability();
    void restoreLocation();
  }
});
watch(() => route.query.conversation, () => { void restoreLocation(); });
watch(() => state.busy, busy => { if (!busy && pendingRestore) void restoreLocation(); });
// 会话切换或末尾新增消息后，在 DOM 更新完毕时自动滚动消息容器到底部
watch([() => state.id, () => state.messages.at(-1)?.message_id], () => {
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight;
}, { flush: 'post' });
onBeforeUnmount(() => {
  unsubscribe?.();
  controller.close();
});
/** 确认删除当前会话：清理远端记录、移除 URL 会话参数并刷新历史列表 */
async function confirmDelete() {
  deleteOpen.value = false;
  const path = route.fullPath;
  await controller.remove();
  if (!state.id && !state.error) {
    if (path === route.fullPath) await updateLocation(null);
    await controller.loadHistory();
  }
}
/**
 * 提交用户输入并驱动流式回复：
 * - 首次创建会话拿到新 ID 时实时写回 URL
 * - 若服务端回报 conversation-missing，则在等待 URL 更新完成后撤销失效的 query 参数
 * - 成功发送后刷新侧边历史列表
 */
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
  if (!state.error) await controller.loadHistory();
}
</script>

<template>
  <p v-if="closed" role="status" class="mx-auto max-w-[760px] px-4 py-5 text-muted-foreground">{{ t('visibility.sessionChanged') }}</p>
  <div v-else class="mx-auto flex max-w-[760px] flex-col gap-4 px-3 py-4 sm:px-6 sm:py-6">
    <!-- 顶部功能标题与历史/新建/删除会话操作栏 -->
    <header class="flex flex-wrap items-start justify-between gap-3" :class="{ 'pr-7': embedded }">
      <div>
        <span class="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary"><Bot class="size-3.5" />{{ label('eyebrow') }}</span>
        <h1 class="mt-2 text-2xl font-semibold tracking-tight">{{ label('title') }}</h1>
        <p class="mt-1 text-sm text-muted-foreground">{{ label('description') }}</p>
        <p v-if="embedded" class="mt-1 text-sm text-muted-foreground">{{ t('aiWriting.composerSource') }}</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="icon" class="size-9 rounded-full" :aria-label="label('history')" :title="label('history')" :disabled="state.busy" @click="historyOpen = true">
          <History class="size-4" aria-hidden="true" />
        </Button>
        <Button variant="secondary" size="icon" class="size-9 rounded-full" :aria-label="label('new')" :title="label('new')" :disabled="state.busy" @click="startNew">
          <Plus class="size-4" aria-hidden="true" />
        </Button>
        <Button v-if="state.id" variant="secondary" size="icon" class="size-9 rounded-full text-muted-foreground hover:text-destructive" :aria-label="t('common.delete')" :title="t('common.delete')" :disabled="state.busy" @click="deleteOpen = true">
          <Trash2 class="size-4" aria-hidden="true" />
        </Button>
      </div>
    </header>
    <!-- AI 服务可用性、当前技能版本与配置修订号状态栏 -->
    <div class="bento-tile flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <AiSkillStatus :availability="state.availability" :skill="state.skill" :model-config-revision="state.modelConfigRevision" />
      <Button variant="secondary" size="sm" class="rounded-full border-0 bg-card/85 hover:bg-card" :disabled="state.busy || state.availability === 'loading'" @click="controller.loadAvailability()">{{ t('aiAvailability.refresh') }}</Button>
    </div>
    <!-- 对话主体卡片：消息列表、流式预览与底部悬浮输入岛 -->
    <section class="bento-card flex min-h-[19rem] min-w-0 flex-col overflow-hidden max-sm:max-h-[max(19rem,calc(100dvh-30rem))] sm:min-h-[28rem]" :aria-label="label('title')">
      <div ref="messageList" class="min-h-0 max-h-[40dvh] flex-1 space-y-5 overflow-y-auto p-3 sm:max-h-[60vh] sm:p-6" aria-live="polite">
        <Button v-if="state.hasOlderMessages" variant="ghost" size="sm" class="w-full rounded-full text-xs text-muted-foreground" :disabled="state.busy || state.savedReplyPending" @click="controller.loadOlderMessages()">
          {{ t('chat.directMessage.loadOlder') }}
        </Button>
        <MotionSkeletonSwap v-if="!state.messages.length && !state.preview">
          <div v-if="purpose === 'knowledge' && (state.availability === 'loading' || state.busy)" aria-busy="true" class="grid justify-items-center gap-3 py-6 md:py-10">
            <Skeleton class="size-12 rounded-full sm:size-16" />
            <Skeleton class="h-4 w-44 rounded-full" />
          </div>
        <div v-else class="py-2 md:py-6">
          <AppEmptyState
            :title="label('empty')"
            class="bg-transparent! shadow-none! max-sm:py-2 max-sm:[&>div:first-child]:mb-2 max-sm:[&>div:first-child]:size-12 max-sm:[&_svg]:size-8"
          />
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
                v-if="purpose === 'writing' && message.content.length <= 280"
                variant="secondary"
                size="sm"
                class="h-7 rounded-full border-0 px-2.5 text-xs"
                :disabled="openingComposer"
                @click="useAsPost(message.content)"
              >{{ t(embedded ? 'aiWriting.applyToComposer' : 'aiWriting.useAsPost') }}</Button>
              <span v-if="purpose === 'writing' && message.content.length > 280" class="self-center text-xs text-muted-foreground">
                {{ t('aiWriting.postTooLong') }}
              </span>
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
                  <NuxtLink v-if="citationHref(source)" class="inline-flex rounded-full bg-card px-2.5 py-0.5 text-xs transition-colors hover:bg-accent" :to="citationHref(source) || ''">{{ label(source.kind) }} #{{ citationId(source) }}</NuxtLink>
                  <span v-else class="inline-flex rounded-full bg-card px-2.5 py-0.5 text-xs text-muted-foreground">{{ label(source.kind) }} #{{ citationId(source) }}</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>
      <p v-if="state.preview" class="max-h-40 overflow-y-auto whitespace-pre-wrap break-words bg-secondary/40 px-4 py-3 text-sm leading-relaxed sm:px-6">{{ state.preview }}<span aria-hidden="true" class="w3-cursor" /></p>
      <div class="shrink-0 p-4 sm:p-5">
        <p v-if="state.insufficientEvidence" role="status" class="mb-3 text-sm text-muted-foreground">{{ label('insufficientEvidence') }}</p>
        <p v-if="state.error === 'generation-stopped'" role="status" class="mb-3 text-sm text-muted-foreground">{{ errorText }}</p>
        <p v-else-if="state.error && !(state.error === 'history' && state.availability !== 'enabled' && state.availability !== 'loading')" role="alert" class="mb-3 text-sm text-destructive">{{ errorText }}</p>
        <div v-if="state.refreshRequired || lastUser || (purpose === 'knowledge' && state.id)" class="mb-3 flex flex-wrap gap-2">
          <Button v-if="state.refreshRequired || (purpose === 'knowledge' && state.id)" variant="secondary" size="sm" class="rounded-full border-0" :disabled="state.busy" @click="controller.retry(false)">{{ label(purpose === 'knowledge' ? 'recheckSources' : 'refreshState') }}</Button>
          <Button v-if="lastUser && !state.savedReplyPending" variant="secondary" size="sm" class="rounded-full border-0" :disabled="state.busy || state.availability !== 'enabled'" @click="controller.retry()">{{ label('retry') }}</Button>
        </div>
        <div class="liquid-glass-island rounded-[26px] p-3.5">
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
                class="h-9 rounded-xl border-0 bg-card/80 shadow-none"
              />
            </div>
            <div v-if="showSearchField" class="space-y-1.5">
              <label for="knowledge-search-phrase" class="text-xs font-medium text-muted-foreground">{{ label('searchLabel') }}</label>
              <Textarea id="knowledge-search-phrase" v-model="state.searchPhrase" :disabled="state.busy" :placeholder="label('searchPlaceholder')" :aria-describedby="'knowledge-search-hint'" rows="1" class="min-h-9 rounded-xl border-0 bg-card/80 shadow-none" />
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
              class="min-h-[48px] resize-none border-0 bg-transparent px-1 py-1 shadow-none focus-visible:ring-0 dark:bg-transparent"
            />
            <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <Select v-if="purpose !== 'knowledge'" v-model="writingMode" :disabled="state.busy">
                  <SelectTrigger :id="`${messageCounterId}-writing-mode`" class="h-8 w-auto gap-1.5 rounded-full border-0 bg-card/85 px-3 text-xs shadow-none">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent class="rounded-2xl">
                    <SelectItem v-for="mode in writingModes" :key="mode" :value="mode" class="rounded-xl">
                      {{ label(`modes.${mode}`) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
                <button
                  v-if="purpose === 'knowledge'"
                  type="button"
                  :disabled="state.busy"
                  :aria-expanded="showSearchField"
                  class="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors"
                  :class="showSearchField ? 'bg-primary/15 text-primary' : 'bg-card/85 text-muted-foreground hover:text-foreground'"
                  @click="searchExpanded = !searchExpanded"
                >
                  <Hash class="h-3.5 w-3.5" />{{ label('searchLabel') }}
                </button>
                <button
                  v-if="!state.id"
                  type="button"
                  :disabled="state.busy"
                  :aria-expanded="showTitleField"
                  class="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors"
                  :class="showTitleField ? 'bg-primary/15 text-primary' : 'bg-card/85 text-muted-foreground hover:text-foreground'"
                  @click="titleExpanded = !titleExpanded"
                >
                  <Plus class="h-3.5 w-3.5" />{{ t('aiWriting.conversationTitle') }}
                </button>
                <label
                  v-if="state.skill?.explicitSelection && state.skill.enabled"
                  :for="`${messageCounterId}-explicit-skill`"
                  class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors"
                  :class="state.explicitSkill ? 'bg-primary/15 text-primary' : 'bg-card/85 text-muted-foreground hover:text-foreground'"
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
                <p :id="messageCounterId" class="text-xs tabular-nums" :class="messageTooLong ? 'text-destructive' : 'text-muted-foreground'">
                  {{ t('aiWriting.messageBytes', { bytes: messageBytes, limit: aiMessageMaxBytes }) }}
                </p>
                <Button v-if="state.generating" type="button" variant="secondary" size="sm" class="h-9 rounded-full border-0 px-3" @click="controller.stopGeneration()">{{ label('stopGeneration') }}</Button>
                <Button type="submit" size="icon" class="size-9 rounded-full" :disabled="state.busy || state.refreshRequired || state.availability !== 'enabled' || messageBytes === 0 || messageTooLong"><Loader2 v-if="state.busy" class="h-4 w-4 animate-spin" /><Send v-else class="h-4 w-4" /><span class="sr-only">{{ label('send') }}</span></Button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </section>

    <!-- 历史会话选择弹窗（支持游标分页加载） -->
    <Dialog v-model:open="historyOpen">
      <DialogContent class="max-w-md">
        <DialogHeader>
          <div class="flex items-center justify-between gap-2 pr-6">
            <DialogTitle class="flex items-center gap-2 text-base font-semibold">
              <History class="h-4 w-4 text-muted-foreground" />{{ label('history') }}
            </DialogTitle>
            <Button variant="ghost" size="sm" class="h-7 rounded-full px-2.5 text-xs" :disabled="state.historyBusy" @click="controller.loadHistory()">{{ t('common.refresh') }}</Button>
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
              class="w-full rounded-2xl px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-secondary aria-[current=true]:bg-primary/10 aria-[current=true]:font-medium"
              @click="selectHistory(item.conversation_id); historyOpen = false"
            >
              <span class="block truncate font-medium">{{ item.title || label('untitled') }}</span>
              <span class="block truncate text-xs text-muted-foreground">{{ item.updated_at || item.conversation_id }}</span>
            </button>
          </li>
        </ul>
        <Button v-if="state.historyCursor" variant="secondary" size="sm" class="w-full rounded-full border-0 text-xs" :disabled="state.historyBusy" @click="controller.loadHistory(false)">{{ t('common.loadMore') }}</Button>
      </DialogContent>
    </Dialog>

    <!-- 删除当前会话二次确认弹窗 -->
    <Dialog v-model:open="deleteOpen">
      <DialogContent><DialogHeader><DialogTitle>{{ label('deleteTitle') }}</DialogTitle><DialogDescription>{{ label('deleteDescription') }}</DialogDescription></DialogHeader><DialogFooter><Button variant="secondary" class="rounded-full border-0" @click="deleteOpen = false">{{ t('common.cancel') }}</Button><Button variant="destructive" class="rounded-full" @click="confirmDelete">{{ t('common.delete') }}</Button></DialogFooter></DialogContent>
    </Dialog>
  </div>
</template>
