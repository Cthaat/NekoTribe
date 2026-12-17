<!--
  群组 AI 草稿工作台面板（GroupDraftPanel）
  职责：内嵌于群管理弹窗的 AI 页签，支持群主/管理员基于群内帖子与评论流式生成周报等草稿、检索历史会话、审阅修改并直接发布为群帖子/公告或保存到云端草稿箱。
  上游/下游：通过 createGroupDraftApi、getAiAvailability、createGroupPost、v2SavePostDraft 与后端交互，并订阅 authQueueFor 以响应登录态/身份切换。
  关键不变量：所有异步任务经由 work() 串行单飞执行，并受 auth.revision / groupId / AbortSignal 联合守卫；发帖置位 publicationUnconfirmed 防网络异常重发；草稿正文上限 4000 UTF-8 字节；支持旧后端忽略 before_sequence 时的 forwardOnly 分页回退。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { createGroupDraftApi, groupDraftKinds } from '@/api/v2/ai-group-draft';
import { v2SavePostDraft } from '@/api/v2/post-drafts';
import type { GroupDraftConversation, GroupDraftKind, GroupDraftMessage } from '@/api/v2/ai-group-draft';
import { createGroupPost, getGroup } from '@/services/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import { aiQuotaRetry } from '@/services/ai-quota-notice';
import { getAiAvailability, aiWorkflowAvailability } from '@/api/v2/ai-availability';
import type { AiAvailabilityState, AiSkillSummary } from '@/services/ai-writing-controller';
import AiSkillStatus from '@/components/AiSkillStatus.vue';
import { usePreferenceStore } from '@/stores/user';
import { canUseGroupDrafts } from '@/utils/group-draft-access';
import { toast } from 'vue-sonner';

const props = defineProps<{ groupId: number }>();
const { t, locale } = useAppLocale();
const label = (key: string) => t(`aiGroupDraft.${key}`);
const localePath = useLocalePath();
const app = useNuxtApp();
const auth = authQueueFor(app);
const account = usePreferenceStore();
// 统一经由 app.runWithContext 发起草稿 API 请求，避免异步回调丢失 Nuxt 上下文
const api = createGroupDraftApi(request => app.runWithContext(request));

// 会话列表、分页游标、当前选中会话及其消息流与流式生成预览文本
const history = ref<GroupDraftConversation[]>([]);
const next = ref<string | null>(null);
const selected = ref<string | null>(null);
const messages = ref<GroupDraftMessage[]>([]);
const preview = ref('');
const kind = ref<GroupDraftKind>('weekly_report');
const skillId = ref<'' | 'group-brief'>('');
const search = ref('');
const searchTerm = computed(() => search.value.trim());
// 校验检索词合法性：禁止孤立 UTF-16 代理对、超过 256 字节或包含 ASCII 控制字符
const invalidSearch = computed(() => !searchTerm.value.isWellFormed() ||
  new TextEncoder().encode(searchTerm.value).length > 256 || /[\u0000-\u001f\u007f]/.test(searchTerm.value));
const allowed = ref(false);
const availability = ref<AiAvailabilityState>('loading');
const skill = ref<AiSkillSummary>();
const modelConfigRevision = ref<number>();
const groupName = ref('');
// 客户端视图与服务端可能不同步时置为 true，要求用户先刷新后再继续写操作
const refreshRequired = ref(false);
const busy = ref<'load'|'page'|'generate'|'review'|'publish'|'delete'|'save'|null>(null);
const notice = ref<string | null>(null);
const quotaRetry = ref(0);
// 正在审阅的助手消息及编辑缓冲，按 UTF-8 字节数控制发帖长度上限（4000 字节）
const review = ref<GroupDraftMessage | null>(null);
const edited = ref('');
const editedBytes = computed(() => new TextEncoder().encode(edited.value.trim()).length);
const announcement = ref(false);
const published = ref<number | null>(null);
// 防重复发帖状态机：发帖请求发出后结果未确认时，必须由用户勾选确认才允许重试发布/保存
const publicationUnconfirmed = ref(false);
const publicationRetryConfirmed = ref(false);
const publicationNeedsConfirmation = computed(() => publicationUnconfirmed.value && !publicationRetryConfirmed.value);
const closed = ref(false);
const deleteConfirm = ref(false);
let current: AbortController | null = null;
let unsubscribe: (() => void) | undefined;
// 当服务端忽略 before_sequence 参数时降级为前向扫描分页模式
let forwardOnly = false;
const oldestPageComplete = ref(false);
const hasOlderMessages = computed(() => !oldestPageComplete.value && (messages.value[0]?.sequence ?? 0) > 1);

// 退出审阅态并复位编辑缓冲及二次确认状态
function clearReview() {
  review.value = null;
  publicationUnconfirmed.value = false;
  publicationRetryConfirmed.value = false;
  deleteConfirm.value = false;
  edited.value = '';
  announcement.value = false;
}
// 当远端返回 404 时从本地移除已不存在的会话并提示缺失
function forgetConversation(id: string) {
  history.value = history.value.filter(item => item.id !== id);
  selected.value = null;
  messages.value = [];
  forwardOnly = false;
  refreshRequired.value = false;
  clearReview();
  notice.value = 'conversationMissing';
}
// 中止在途请求并彻底清空当前群组的草稿工作区状态（用于群组切换、权限失效或身份变更）
function invalidate() {
  current?.abort();
  current = null;
  preview.value = '';
  busy.value = null;
  allowed.value = false;
  availability.value = 'loading';
  skill.value = undefined;
  modelConfigRevision.value = undefined;
  groupName.value = '';
  history.value = [];
  next.value = null;
  selected.value = null;
  messages.value = [];
  forwardOnly = false;
  skillId.value = '';
  search.value = '';
  refreshRequired.value = false;
  published.value = null;
  clearReview();
}
onMounted(() => {
  // 监听认证身份变更：立刻作废工作区并锁定面板，防止跨账号泄露或误操作
  unsubscribe = auth.subscribe(() => {
    invalidate();
    closed.value = true;
  });
  void reload();
});
onBeforeUnmount(() => {
  unsubscribe?.();
  current?.abort();
});
// 群组 ID 变化时重置上下文并重新加载新群组的权限与会话历史
watch(() => props.groupId, () => {
  invalidate();
  closed.value = false;
  void reload();
});

// 兼容 FetchError 的 statusCode 与标准 Response/自定义错误的 status 字段
function statusCode(error: unknown): number | undefined {
  const value = error as { statusCode?: number; status?: number } | null;
  return value?.statusCode ?? value?.status;
}

// 统一异步任务调度器：保证单飞互斥，校验群组/身份修订号有效性，并集中处理 404/401/403/配额/冲突等错误分支
async function work(
  phase: NonNullable<typeof busy.value>,
  action: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>,
  historyConversationId?: string
) {
  if (current || closed.value || !account.isLoggedIn || auth.isIdentityChanging) return;
  const request = new AbortController();
  const groupId = props.groupId, revision = auth.revision;
  const valid = () => current === request && !request.signal.aborted &&
    groupId === props.groupId && revision === auth.revision && !closed.value && account.isLoggedIn;
  current = request;
  busy.value = phase;
  notice.value = null;
  try {
    await action(request.signal, valid);
  } catch (error) {
    if (!valid()) return;
    const status = statusCode(error);
    // 选中的历史会话在服务端已被删除：直接本地移除并提示
    if (status === 404 && historyConversationId && selected.value === historyConversationId) {
      forgetConversation(historyConversationId);
      return;
    }
    // 鉴权或群组管理权限丧失：清空敏感草稿状态
    if (status === 401 || status === 403) {
      invalidate();
      notice.value = 'forbidden';
      return;
    }
    if (phase === 'save') {
      toast.error(t('post.drafts.saveFailed'));
      return;
    }
    // AI 生成触发频率/额度限制时提取退避秒数并展示配额提示
    const retry = phase === 'generate' ? aiQuotaRetry(error) : null;
    if (retry !== null) {
      quotaRetry.value = retry;
      notice.value = quotaRetry.value ? 'quotaRetry' : 'quota';
      return;
    }
    // 写操作或已选会话加载失败时将本地消息标记为脏态，强制刷新后再操作；发帖失败保留审阅文本便于用户核对后重试
    if (phase !== 'page' && (phase !== 'load' || selected.value)) {
      refreshRequired.value = true;
      messages.value = [];
      if (phase !== 'publish' && phase !== 'load') clearReview();
    }
    notice.value = phase === 'publish' && publicationUnconfirmed.value ? 'publishFailed' : phase === 'delete' ? 'deleteFailed' :
      status === 409 ? 'conflict' : status === 503 ? 'unavailable' : 'requestFailed';
  } finally {
    if (current === request) {
      preview.value = '';
      current = null;
      busy.value = null;
    }
  }
}

// 按游标分页拉取当前群组专属的 AI 草稿会话列表，并按 id 去重合并
async function pageHistory(after: string | null, signal: AbortSignal, valid: () => boolean) {
  const page = await api.list(props.groupId, after, signal);
  if (!valid()) return;
  const byId = new Map((after ? history.value : []).map(item => [item.id, item]));
  for (const item of page.items) {
    if (item.purpose === 'group' && item.groupId === props.groupId) byId.set(item.id, item);
  }
  history.value = [...byId.values()];
  next.value = page.next;
}
// 前向扫描分页：在不支持 before_sequence 的服务端上，通过滑动窗口持续读取直至逼近 before 序号并保留末尾 50 条
async function readForwardPage(id: string, signal: AbortSignal, result: GroupDraftMessage[] = [], before = Infinity) {
  let after = result.at(-1)?.sequence ?? 0;
  while (!signal.aborted) {
    const page = await api.messages(id, after, 50, signal);
    result = [...result, ...page.filter(message => message.sequence < before)].slice(-50);
    const last = page.at(-1)?.sequence ?? after;
    if (page.length < 50 || last >= before) return result;
    after = last;
  }
  throw signal.reason;
}
// 读取会话最新一页消息；若后端忽略 before_sequence 返回从 sequence=1 开始的满页，则自动切换为 forwardOnly 模式
async function readMessages(id: string, signal: AbortSignal) {
  const messages = await api.messages(id, 0, 50, signal, 10_000_000_000);
  // A server that ignores before_sequence returns its first full page.
  if (messages.length < 50 || messages[0]?.sequence !== 1) return {messages, forwardOnly:false};
  return {messages:await readForwardPage(id, signal, messages), forwardOnly:true};
}
// 向上翻页加载更早的历史消息并拼接至当前消息队列头部
function loadOlderMessages() {
  const id = selected.value;
  const first = messages.value[0]?.sequence;
  if (!allowed.value || refreshRequired.value || !id || !first || !hasOlderMessages.value) return;
  return work('page', async (signal, valid) => {
    const page = forwardOnly ? await readForwardPage(id, signal, [], first) : await api.messages(id, 0, 50, signal, first);
    if (valid()) {
      messages.value = [...page, ...messages.value];
      oldestPageComplete.value = page.length < 50;
    }
  }, id);
}
// 全量重载工作台：依次校验群草稿权限、并行拉取会话历史与 AI 可用性、重载选中会话，并在审阅源未冲突时自动恢复审阅上下文
function reload() {
  return work('load', async (signal, valid) => {
    const previousReview = review.value;
    publicationRetryConfirmed.value = false;
    allowed.value = false;
    messages.value = [];
    deleteConfirm.value = false;
    const group = await app.runWithContext(() => getGroup(props.groupId));
    if (!valid()) return;
    if (group.id !== props.groupId || !canUseGroupDrafts(group)) {
      invalidate();
      notice.value = 'forbidden';
      return;
    }
    groupName.value = group.name;
    availability.value = 'loading';
    skill.value = undefined;
    modelConfigRevision.value = undefined;
    const status = app.runWithContext(() => getAiAvailability(signal)).then(
      flags => {
        if (!valid()) return;
        availability.value = aiWorkflowAvailability(flags, 'group');
        skill.value = flags.skills?.find(item => item.purpose === 'group');
        modelConfigRevision.value = flags.modelConfigRevision;
      },
      () => { if (valid()) availability.value = 'unknown'; }
    );
    await Promise.all([pageHistory(null, signal, valid), status]);
    let freshReview: GroupDraftMessage | undefined;
    if (selected.value && valid()) {
      const id = selected.value;
      try {
        const recent = await readMessages(id, signal);
        if (!valid()) return;
        const list = recent.messages;
        // 若刷新前正在审阅较早页的消息，按精确 sequence 单独回查以校验一致性
        if (previousReview) {
          freshReview = list.find(message => message.id === previousReview.id);
          if (!freshReview && list[0] && previousReview.sequence < list[0].sequence) {
            [freshReview] = await api.messages(id, previousReview.sequence - 1, 1, signal);
          }
        }
        if (valid()) {
          messages.value = list;
          oldestPageComplete.value = list.length < 50;
          forwardOnly = recent.forwardOnly;
        }
      } catch (error) {
        if (statusCode(error) !== 404) throw error;
        if (valid()) forgetConversation(id);
      }
    }
    if (!valid()) return;
    allowed.value = true;
    refreshRequired.value = false;
    // 对比审阅消息快照：内容与引用源均一致时无缝恢复审阅，否则判定为版本冲突并清空审阅表单
    if (previousReview && selected.value) {
      if (freshReview && sameDraft(previousReview, freshReview)) {
        review.value = freshReview;
        notice.value = 'reviewRestored';
      } else {
        clearReview();
        notice.value = 'conflict';
      }
    }
  });
}
// 切换至指定的历史会话；若点击已选中的会话则直接触发 reload 刷新
function openConversation(item: GroupDraftConversation) {
  if (!allowed.value || !history.value.some(value => value.id === item.id)) return;
  if (selected.value === item.id) return reload();
  return work('load', async (signal, valid) => {
    selected.value = item.id;
    messages.value = [];
    published.value = null;
    clearReview();
    const recent = await readMessages(item.id, signal);
    if (valid()) {
      messages.value = recent.messages;
      oldestPageComplete.value = recent.messages.length < 50;
      forwardOnly = recent.forwardOnly;
      refreshRequired.value = false;
    }
  }, item.id);
}
// 重置选中态以开启全新草稿会话（真正创建会话延迟至首次 generate 时执行）
function newConversation() {
  if (busy.value || !allowed.value) return;
  selected.value = null;
  messages.value = [];
  refreshRequired.value = false;
  notice.value = null;
  published.value = null;
  clearReview();
}
// 触发流式 AI 草稿生成：按需懒创建会话，流式渲染预览文本，并在生成完成后回读服务端持久化消息
function generate() {
  if (!allowed.value || availability.value !== 'enabled' || refreshRequired.value || review.value || deleteConfirm.value || invalidSearch.value) return;
  return work('generate', async (signal, valid) => {
    const mode = kind.value;
    const selectedSkill = skillId.value || undefined;
    const term = searchTerm.value || undefined;
    let id = selected.value;
    if (!id) {
      const item = await api.create(props.groupId, signal);
      if (!valid()) return;
      id = selected.value = item.id;
      history.value = [item, ...history.value.filter(row => row.id !== item.id)];
    }
    const generated = await api.generate(id, mode, messages.value.at(-1)?.sequence ?? 0, signal, selectedSkill, term, text => {
      if (valid()) preview.value += text;
    });
    if (!valid()) return;
    preview.value = '';
    busy.value = 'load';
    try {
      const recent = await readMessages(id, signal);
      if (!valid()) return;
      messages.value = recent.messages;
      oldestPageComplete.value = recent.messages.length < 50;
      forwardOnly = recent.forwardOnly;
      if (!generated) notice.value = 'insufficient';
    } catch (error) {
      if (!valid()) return;
      // 若生成已落库但回读消息发生瞬态失败，不抛出普通错误而是提示用户刷新以拉取已保存结果
      if (!generated || [401, 403, 404].includes(statusCode(error) ?? 0)) throw error;
      messages.value = [];
      refreshRequired.value = true;
      clearReview();
      notice.value = 'generationSaved';
    }
  });
}
// 经用户二次确认后删除当前选中的草稿会话
function removeConversation() {
  const id = selected.value;
  if (!id || !allowed.value || !deleteConfirm.value || refreshRequired.value) return;
  return work('delete', async (signal, valid) => {
    await api.remove(id, signal);
    if (!valid()) return;
    history.value = history.value.filter(item => item.id !== id);
    selected.value = null;
    messages.value = [];
    clearReview();
    notice.value = 'deleted';
  });
}
// 手动中止正在进行的流式生成，并置位 refreshRequired 以防服务端已落库部分消息导致视图漂移
function cancelGeneration() {
  if (busy.value !== 'generate') return;
  current?.abort();
  current = null;
  preview.value = '';
  busy.value = null;
  messages.value = [];
  refreshRequired.value = true;
  notice.value = 'cancelled';
}

// 写前一致性校验：向服务端按 sequence 精确读取该条草稿消息，确认内容与来源引用未发生变化
async function confirmSource(message: GroupDraftMessage, id: string, signal: AbortSignal) {
  const [fresh] = await api.messages(id, message.sequence - 1, 1, signal);
  return sameDraft(message, fresh);
}
// 严格比对两条草稿消息的 ID、序号、角色、正文及引用源列表是否完全一致且包含有效来源
function sameDraft(message: GroupDraftMessage, fresh?: GroupDraftMessage) {
  return fresh?.id === message.id && fresh.sequence === message.sequence && fresh.role === 'assistant' &&
    fresh.content === message.content && fresh.sources.length > 0 &&
    JSON.stringify(fresh.sources) === JSON.stringify(message.sources);
}
// 检测到草稿冲突或失效时清空本地列表并要求用户刷新
function markStale() {
  messages.value = [];
  refreshRequired.value = true;
  clearReview();
  notice.value = 'conflict';
}
// 进入草稿审阅编辑态：先向服务端复核源消息未过期且具备有效引用源
function startReview(message: GroupDraftMessage) {
  const id = selected.value;
  if (!id || !allowed.value || refreshRequired.value || deleteConfirm.value || !message.sources.length) return;
  return work('review', async (signal, valid) => {
    const available = await confirmSource(message, id, signal);
    if (!valid()) return;
    if (!available) return markStale();
    review.value = message;
    edited.value = message.content;
    announcement.value = false;
    published.value = null;
  });
}
// 将审阅编辑后的草稿正式发布为群帖子或公告；发帖前置位 publicationUnconfirmed 防止超时重试引发重复发帖
function publish() {
  const id = selected.value, draft = review.value, content = edited.value.trim();
  if (!id || !draft || !allowed.value || refreshRequired.value || publicationNeedsConfirmation.value || !content || editedBytes.value > 4000) return;
  const isAnnouncement = announcement.value, groupId = props.groupId;
  return work('publish', async (signal, valid) => {
    const available = await confirmSource(draft, id, signal);
    if (!valid()) return;
    if (!available) return markStale();
    publicationUnconfirmed.value = true;
    publicationRetryConfirmed.value = false;
    const post = await app.runWithContext(() => createGroupPost(groupId, {content, is_announcement:isAnnouncement}, signal));
    if (!valid()) return;
    clearReview();
    published.value = post.id;
    notice.value = 'published';
  });
}
// 将审阅中的草稿保存至用户的群组云端草稿箱，便于后续在发帖编辑器中继续完善
function saveCloudDraft() {
  const id = selected.value, draft = review.value, content = edited.value.trim();
  if (!id || !draft || !allowed.value || refreshRequired.value || publicationNeedsConfirmation.value || !content || editedBytes.value > 4000) return;
  const groupId = props.groupId, isAnnouncement = announcement.value;
  return work('save', async (signal, valid) => {
    const available = await confirmSource(draft,id,signal);
    if (!valid()) return;
    if (!available) return markStale();
    await app.runWithContext(() => v2SavePostDraft({group_id:groupId,content,is_announcement:isAnnouncement},null,signal));
    if (!valid()) return;
    clearReview();
    toast.success(t('post.drafts.saved'));
  });
}
// 构造指向群内帖子及可选评论锚点的本地化跳转链接（用于引用溯源和发布后直达）
const postHref = (postId: number, commentId?: number) => localePath({
  path:'/groups/posts',
  query:{group:props.groupId, post:postId, comments:'1', ...(commentId === undefined ? {} : {comment:commentId})}
});
</script>

<template>
  <section :aria-label="label('title')" class="grid min-w-0 gap-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <h3 class="text-base font-semibold">{{ label('title') }}</h3>
        <p v-if="allowed && groupName" class="break-words text-sm text-muted-foreground">{{ groupName }}</p>
      </div>
      <Button type="button" size="sm" variant="outline" :disabled="!!busy || closed" @click="reload">{{ t('common.refresh') }}</Button>
    </div>
    <p v-if="closed" role="status" class="text-sm text-muted-foreground">{{ label('sessionChanged') }}</p>
    <p v-else-if="busy" role="status" class="text-sm text-muted-foreground">{{ label(busy === 'generate' ? 'generating' : 'working') }}</p>
    <p v-if="preview" class="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border p-3 text-sm">{{ preview }}</p>
    <p v-if="notice" role="status" class="text-sm text-muted-foreground">
      {{ t(`aiGroupDraft.${notice}`, {seconds: quotaRetry}) }}
    </p>
    <NuxtLink v-if="published" :to="postHref(published)" class="text-sm underline">{{ label('openPost') }}</NuxtLink>
    <NuxtLink v-if="publicationUnconfirmed && !busy" :to="localePath({path:'/groups/posts',query:{group:groupId}})" target="_blank" rel="noopener noreferrer" class="text-sm underline">
      {{ label('checkGroupPostsNewTab') }}
    </NuxtLink>
    <template v-if="allowed">
      <!-- 历史草稿会话列表与新建/删除入口 -->
      <div class="grid gap-2 rounded-lg border p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h4 class="text-sm font-medium">{{ label('history') }}</h4>
          <div class="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" :disabled="!!busy" @click="newConversation">{{ label('new') }}</Button>
            <Button v-if="selected && !review" type="button" size="sm" variant="outline" :disabled="!!busy || refreshRequired" @click="deleteConfirm = true">{{ label('delete') }}</Button>
          </div>
        </div>
        <ul v-if="history.length" class="max-h-40 space-y-1 overflow-y-auto">
          <li v-for="item in history" :key="item.id">
            <button type="button" class="w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted aria-[current=true]:bg-muted" :aria-current="selected === item.id" :disabled="!!busy" @click="openConversation(item)">
              {{ item.title || label('untitled') }}
              <span class="block truncate text-xs text-muted-foreground">{{ item.updatedAt }}</span>
            </button>
          </li>
        </ul>
        <p v-else-if="!busy" class="text-sm text-muted-foreground">{{ label('noHistory') }}</p>
        <Button v-if="next" type="button" size="sm" variant="ghost" :disabled="!!busy" @click="work('page', (signal, valid) => pageHistory(next, signal, valid))">{{ label('more') }}</Button>
      </div>
      <section v-if="deleteConfirm" class="grid gap-2 rounded-lg border p-3">
        <p class="text-sm">{{ label('deleteQuestion') }}</p>
        <div class="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="destructive" :disabled="!!busy" @click="removeConversation">{{ label('confirmDelete') }}</Button>
          <Button type="button" size="sm" variant="outline" :disabled="!!busy" @click="deleteConfirm = false">{{ t('common.cancel') }}</Button>
        </div>
      </section>

      <!-- 生成配置栏：草稿类型、技能模式、可选主题检索词与生成/取消按钮 -->
      <div class="flex flex-wrap items-end gap-2">
        <label class="grid gap-1 text-sm">
          {{ label('kind') }}
          <select v-model="kind" :disabled="!!busy || !!review" class="h-9 rounded-md border bg-background px-2">
            <option v-for="mode in groupDraftKinds" :key="mode" :value="mode">{{ label(mode) }}</option>
          </select>
        </label>
        <label class="grid gap-1 text-sm">
          {{ label('skill') }}
          <select v-model="skillId" :disabled="!!busy || !!review" class="h-9 rounded-md border bg-background px-2">
            <option value="">{{ label('automaticSkill') }}</option>
            <option value="group-brief">{{ label('groupBriefSkill') }}</option>
          </select>
        </label>
        <label v-if="!review" class="grid gap-1 text-sm">
          {{ label('searchTerm') }}
          <input v-model="search" type="text" :disabled="!!busy" :aria-invalid="invalidSearch" class="h-9 rounded-md border bg-background px-2" />
        </label>
        <Button type="button" :disabled="!!busy || availability !== 'enabled' || refreshRequired || !!review || deleteConfirm || invalidSearch" @click="generate">{{ label('generate') }}</Button>
        <Button v-if="busy === 'generate'" type="button" variant="outline" @click="cancelGeneration">{{ t('common.cancel') }}</Button>
      </div>
      <p v-if="invalidSearch && !review" role="alert" class="text-sm text-destructive">{{ label('searchInvalid') }}</p>
      <AiSkillStatus v-if="skill || modelConfigRevision !== undefined || availability !== 'enabled'" :availability="availability" :skill="skill" :model-config-revision="modelConfigRevision" />
      <!-- 审阅与发布表单：展示字节计数、公告开关及未确认重试复选框 -->
      <section v-if="review" class="grid gap-3 rounded-lg border p-3">
        <h4 class="text-sm font-semibold">{{ label('reviewTitle') }}</h4>
        <Textarea v-model="edited" :aria-label="label('draftText')" rows="6" :disabled="!!busy"
          :aria-invalid="editedBytes > 4000" />
        <p class="text-xs" :class="editedBytes > 4000 ? 'text-destructive' : 'text-muted-foreground'">
          {{ t('aiGroupDraft.draftBytes', { bytes: editedBytes }) }}
        </p>
        <p v-if="editedBytes > 4000" role="alert" class="text-sm text-destructive">{{ label('tooLong') }}</p>
        <label class="flex items-center gap-2 text-sm"><input v-model="announcement" type="checkbox" :disabled="!!busy" />{{ label('publishAsAnnouncement') }}</label>
        <label v-if="publicationUnconfirmed && !refreshRequired" class="flex items-center gap-2 text-sm">
          <input v-model="publicationRetryConfirmed" type="checkbox" :disabled="!!busy" />{{ label('confirmPublicationRetry') }}
        </label>
        <div class="flex flex-wrap gap-2">
          <Button type="button" :disabled="!!busy || refreshRequired || publicationNeedsConfirmation || !editedBytes || editedBytes > 4000" @click="publish">{{ label('confirmPublish') }}</Button>
          <Button type="button" variant="outline" :disabled="!!busy || refreshRequired || publicationNeedsConfirmation || !editedBytes || editedBytes > 4000" @click="saveCloudDraft">{{ t('post.drafts.save') }}</Button>
          <Button type="button" variant="outline" :disabled="!!busy" @click="clearReview">{{ t('common.cancel') }}</Button>
        </div>
      </section>
      <!-- 助手生成的草稿历史记录（倒序展示，附带模型版本、工具与溯源链接） -->
      <article v-for="message in messages.filter(entry => entry.role === 'assistant').reverse()" :key="message.id" class="grid gap-2 rounded-lg border p-3">
        <p class="whitespace-pre-wrap break-words text-sm">{{ message.sources.length ? message.content : label('staleDraft') }}</p>
        <p v-if="message.sources.length && message.modelVersion" class="break-all text-xs text-muted-foreground">
          {{ t('aiModelVersion') }} · {{ message.modelVersion }}
        </p>
        <p v-if="message.sources.length && message.configRevision !== null" class="text-xs text-muted-foreground">
          {{ t('aiReplyConfigRevision', { revision: message.configRevision }) }}
        </p>
        <p v-if="message.tools?.length" class="text-xs text-muted-foreground">
          {{ t('aiGroupDraft.usedTools', { tools: message.tools.map(tool => label(tool)).join(locale === 'en' ? ', ' : '、') }) }}
        </p>
        <ul v-if="message.sources.length" :aria-label="label('sources')" class="flex flex-wrap gap-x-3 gap-y-1 text-xs">
          <li v-for="source in message.sources" :key="`${source.kind}-${source.source_id}`">
            <NuxtLink :to="postHref(source.post_id, source.kind === 'comment' ? source.source_id : undefined)" class="underline underline-offset-2">{{ label(source.kind) }} #{{ source.source_id }}</NuxtLink>
          </li>
        </ul>
        <Button v-if="message.sources.length" type="button" size="sm" variant="outline" class="justify-self-start" :disabled="!!busy || !!review || refreshRequired || deleteConfirm" @click="startReview(message)">{{ label('review') }}</Button>
      </article>
      <Button v-if="selected && hasOlderMessages" type="button" variant="ghost" size="sm" :disabled="!!busy || refreshRequired" @click="loadOlderMessages">{{ t('chat.directMessage.loadOlder') }}</Button>
    </template>
  </section>
</template>
