<!--
  AI 审核建议辅助面板组件（ModerationAdvicePanel）。
  嵌入审核详情弹窗内，针对指定目标（kind + targetId）负责检测 AI 工作流可用性、拉取历史建议记录、
  流式生成新的风险与处置建议、提交人工评分反馈以及删除当前/历史会话；
  同时订阅 authQueueFor 身份版本变更，在账号切换或登出时立即中止在途请求并清空数据，防止跨账号状态污染。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { Button } from '@/components/ui/button';
import { createModerationAdviceApi, moderationAdviceTarget, moderationRatings } from '@/api/v2/ai-moderation-advice';
import type { ModerationAdviceHistory, ModerationAdviceMessage, ModerationAdviceSource, ModerationRating } from '@/api/v2/ai-moderation-advice';
import { authQueueFor } from '@/services/auth-request-queue';
import { aiQuotaRetry } from '@/services/ai-quota-notice';
import { getAiAvailability, aiWorkflowAvailability } from '@/api/v2/ai-availability';
import type { AiAvailabilityState, AiSkillSummary } from '@/services/ai-writing-controller';
import AiSkillStatus from '@/components/AiSkillStatus.vue';

const props = defineProps<{ kind: string; targetId: number }>();
const { t, locale } = useAppLocale();
const localePath = useLocalePath();
const label = (key: string) => t(`moderationAdvice.${key}`);
const app = useNuxtApp();
// 绑定当前认证请求队列与初始化时的身份版本号，用于检测跨账号切换并阻断过期回调
const auth = authQueueFor(app);
const owner = auth.revision;
const api = createModerationAdviceApi(request => app.runWithContext(request));
// 将外部传入的 kind/targetId 规范化为后端受支持的 AI 审核目标；不受支持时隐藏整个面板
const target = computed(() => moderationAdviceTarget(props.kind, props.targetId));

/** 根据建议引用的原文来源（群组帖或公开帖，及可选评论 ID）生成本地化跳转路径 */
function sourceHref(source: ModerationAdviceSource): string {
  const { postId, groupId, commentId } = source;
  if (groupId !== null) {
    return localePath({
      path: '/groups/posts',
      query: { group: groupId, post: postId, ...(commentId === null ? {} : { comment: commentId }) }
    });
  }
  return localePath({
    path: `/tweet/${postId}`,
    query: commentId === null ? {} : { comment: commentId }
  });
}
const open = ref(false);
type AdviceTarget = NonNullable<typeof target.value>;
/** 面板内所有受控异步操作类型，统一经由 load() 串行互斥调度 */
type Request = 'history' | 'older' | 'generate' | 'remove' | {message: ModerationAdviceMessage; rating: ModerationRating};
const busy = ref<'history' | 'older' | 'generate' | 'feedback' | 'remove' | null>(null);
const generating = ref(false);
// 流式生成阶段的实时增量预览文本
const preview = ref('');
const history = ref<ModerationAdviceHistory | null>(null);
// 二次删除确认快照，绑定发起时的历史对象与目标以防异步变更后误删其他会话
const deleteConfirm = shallowRef<{
  history: ModerationAdviceHistory; target: AdviceTarget; id: string; message?: ModerationAdviceMessage;
} | null>(null);

/** 记录各非当前历史会话的首条（最新）消息 ID，仅在该消息上展示历史会话删除按钮 */
const latestHistoricalMessageIds = computed(() => {
  const current = history.value;
  const ids = new Map<string, string>();
  for (const message of current?.messages ?? []) {
    if (message.conversationId !== current?.conversationId && !ids.has(message.conversationId)) {
      ids.set(message.conversationId, message.id);
    }
  }
  return ids;
});
// AI 能力可用性、对应审核技能元数据及显式选用开关
const availability = ref<AiAvailabilityState>('loading');
const skill = ref<AiSkillSummary>();
const modelConfigRevision = ref<number>();
const explicitSkill = ref(false);
const notice = ref<string | null>(null);
const quotaRetry = ref(0);
/** 合并当前忙碌阶段与最近一次操作提示，驱动无障碍状态栏展示 */
const statusLabel = computed(() =>
  busy.value === 'generate' ? 'generating' : busy.value === 'history' || busy.value === 'older' ? 'loading' :
    busy.value === 'feedback' ? 'feedbackSaving' : busy.value === 'remove' ? 'deleting' : notice.value
);
const expired = ref(auth.isIdentityChanging);
// 当前唯一在途请求的 AbortController，实现并发互斥与即时中断
let active: AbortController | null = null;

/** 中止所有在途请求并将面板状态重置为初始值（切目标、收起面板或身份变更时调用） */
function clear() {
  active?.abort();
  active = null;
  preview.value = '';
  busy.value = null;
  generating.value = false;
  history.value = null;
  deleteConfirm.value = null;
  availability.value = 'loading';
  skill.value = undefined;
  modelConfigRevision.value = undefined;
  explicitSkill.value = false;
  notice.value = null;
}

/** 校验当前登录身份是否仍与面板创建时一致，否则标记过期并清空敏感数据 */
function checkOwner() {
  if (auth.revision === owner && !auth.isIdentityChanging) return;
  expired.value = true;
  clear();
}
let stop: (() => void) | undefined;
onMounted(() => {
  stop = auth.subscribe(checkOwner);
  checkOwner();
});
onBeforeUnmount(() => {
  stop?.();
  active?.abort();
  active = null;
});
// 审核目标变化时清空旧会话状态，若面板当前处于展开态则立即拉取新目标的历史记录
watch(target, () => {
  clear();
  if (open.value) void load('history');
});

/** 格式化消息创建时间，非法时间字符串安全返回空串 */
function formattedDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale.value === 'en' ? 'en' : 'zh', {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(date);
}

/**
 * AI 审核建议核心状态机：统一调度拉历史、翻旧页、流式生成、提交评分反馈与删除会话。
 * 通过单一 active AbortController 与 valid() 竞态校验闭包，确保身份切换、面板关闭或目标更换后不会回写陈旧状态。
 */
async function load(request: Request) {
  const currentTarget = target.value;
  if (!currentTarget || active || !open.value || expired.value || auth.isIdentityChanging || auth.revision !== owner) return;
  const previous = history.value;
  const feedback = typeof request === 'object' ? request : null;
  // 删除操作必须严格匹配二次确认快照中的历史实例与目标对象
  const deleteId = request === 'remove' && previous === deleteConfirm.value?.history &&
    currentTarget === deleteConfirm.value?.target ? deleteConfirm.value.id : null;
  if (request === 'remove' && !deleteId) return;
  if (request === 'generate' && (!previous || availability.value !== 'enabled')) return;
  if (request === 'older' && !previous?.older.size) return;
  if (feedback && (!feedback.message.advice || feedback.message.rating === feedback.rating ||
      !previous?.messages.includes(feedback.message))) return;
  const controller = new AbortController();
  const { signal } = controller;
  // 每次异步恢复后校验当前请求是否仍拥有状态写权限
  const valid = () => active === controller && !expired.value && open.value &&
    !signal.aborted && !auth.isIdentityChanging && auth.revision === owner && target.value === currentTarget;
  active = controller;
  busy.value = typeof request === 'string' ? request : 'feedback';
  deleteConfirm.value = null;
  // 仅评分反馈与翻旧页保留现有历史列表，其余操作先清空以避免展示过时记录
  if (!feedback && request !== 'older') history.value = null;
  notice.value = null;
  let generationSaved = false;
  try {
    let insufficient = false;
    // 分支 1：流式生成新审核建议（无活动会话时先创建会话，再流式接收增量文本）
    if (request === 'generate' && previous) {
      const id = previous.conversationId ?? await api.create(currentTarget, signal);
      if (!valid()) return;
      generating.value = true;
      const skillId = explicitSkill.value && skill.value?.explicitSelection && skill.value.enabled ? 'moderation-advice' : undefined;
      insufficient = !await api.generate(id, currentTarget, locale.value === 'en' ? 'en' : 'zh', previous.sequence, signal, skillId, text => {
        if (valid()) preview.value += text;
      });
      if (!valid()) return;
      preview.value = '';
      generationSaved = !insufficient;
      generating.value = false;
    }
    // 分支 2：人工对已生成建议提交评分反馈并就地替换对应消息
    if (feedback && previous) {
      const confirmed = await api.rate(feedback.message, feedback.rating, currentTarget, signal);
      if (!valid()) return;
      history.value = confirmed ? {
        ...previous,
        messages: previous.messages.map(message => message === feedback.message ? confirmed : message)
      } : null;
      notice.value = confirmed ? 'feedbackSaved' : 'conflict';
      return;
    }
    // 分支 3：执行已确认的会话删除
    if (deleteId) {
      await api.remove(deleteId, signal);
      if (!valid()) return;
    }
    // 刷新历史时并行探测 AI 服务可用性与审核技能配置
    const status = request === 'history' ? app.runWithContext(() => getAiAvailability(signal)).then(
      flags => {
        if (!valid()) return;
        availability.value = aiWorkflowAvailability(flags, 'moderation');
        skill.value = flags.skills?.find(item => item.purpose === 'moderation');
        modelConfigRevision.value = flags.modelConfigRevision;
      },
      () => { if (valid()) availability.value = 'unknown'; }
    ) : Promise.resolve();
    if (request === 'history') {
      availability.value = 'loading';
      skill.value = undefined;
      modelConfigRevision.value = undefined;
      explicitSkill.value = false;
    }
    const pending = request === 'older' && previous
      ? api.older(previous, currentTarget, signal)
      : api.history(currentTarget, signal);
    const [result] = await Promise.all([pending, status]);
    if (!valid()) return;
    history.value = result;
    if (insufficient) notice.value = 'insufficient';
    else if (deleteId) notice.value = 'deleted';
  } catch (error) {
    if (!valid()) return;
    // 优先处理 AI 配额限流错误：恢复原历史列表并提示需等待的重试秒数
    const retry = request === 'generate' ? aiQuotaRetry(error) : null;
    if (retry !== null) {
      quotaRetry.value = retry;
      history.value = previous;
      notice.value = 'quota';
      return;
    }
    // 按操作类型与 HTTP 状态码映射细分错误提示（区分已生成保存但刷新失败、版本冲突、服务不可用与鉴权失败）
    const status = (error as {statusCode?: number; status?: number})?.statusCode ??
      (error as {status?: number})?.status;
    history.value = null;
    notice.value = deleteId ? 'deleteUnknown' :
      generationSaved && status !== 401 && status !== 403 && status !== 404 ? 'generationSaved' :
      status === 409 || (feedback && status === 404) ? 'conflict' :
      status === 503 ? (feedback ? 'feedbackUnavailable' : 'unavailable') :
      status === 401 || status === 403 ? 'forbidden' : (feedback ? 'feedbackFailed' : 'failed');
  } finally {
    if (active === controller) {
      preview.value = '';
      active = null;
      busy.value = null;
      generating.value = false;
    }
  }
}

/** 主动中止正在流式输出的生成请求，并立即恢复可交互状态 */
function stopGeneration() {
  if (!generating.value || !active) return;
  const controller = active;
  active = null;
  controller.abort();
  busy.value = null;
  generating.value = false;
  preview.value = '';
  notice.value = 'generationStopped';
}

/** 折叠/展开 AI 建议面板；展开时立即触发历史记录与可用性探测 */
function toggle() {
  open.value = !open.value;
  clear();
  if (open.value) void load('history');
}

/** 进入删除会话的二次确认状态（传入 message 时表示删除该消息所属历史会话，否则删除当前活动会话） */
function askDelete(message?: ModerationAdviceMessage) {
  const current = history.value, currentTarget = target.value;
  if (!current || !currentTarget || busy.value || expired.value) return;
  if (message && !current.messages.includes(message)) return;
  const id = message?.conversationId ?? current.conversationId;
  if (id) deleteConfirm.value = {history: current, target: currentTarget, id, message};
}
</script>

<template>
  <section v-if="target" class="grid min-w-0 gap-3">
    <Button type="button" size="sm" variant="outline" class="w-fit" :aria-expanded="open" @click="toggle">
      {{ label(open ? 'hide' : 'title') }}
    </Button>
    <div v-if="open" class="grid gap-3 rounded-md border border-border/60 p-3 text-sm" :aria-busy="busy !== null">
      <p v-if="expired" role="status">{{ label('sessionChanged') }}</p>
      <template v-else>
        <p class="text-muted-foreground">{{ label('description') }}</p>
        <div class="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="secondary" :disabled="!history || busy !== null || availability !== 'enabled'" @click="load('generate')">
            {{ label('generate') }}
          </Button>
          <Button v-if="generating" type="button" size="sm" variant="outline" @click="stopGeneration">
            {{ label('stopGeneration') }}
          </Button>
          <Button type="button" size="sm" variant="ghost" :disabled="busy !== null" @click="load('history')">
            {{ label('refresh') }}
          </Button>
          <Button v-if="history?.conversationId && !deleteConfirm" type="button" size="sm" variant="outline" :disabled="busy !== null" @click="askDelete()">
            {{ label('deleteConversation') }}
          </Button>
        </div>
        <p v-if="preview" class="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border p-3 text-sm">{{ preview }}</p>
        <div v-if="deleteConfirm" class="grid gap-2 rounded-md border p-3" :aria-label="label('deleteConversation')" role="group">
          <p>{{ label(deleteConfirm.message ? 'deleteHistoricalPrompt' : 'deletePrompt') }}</p>
          <time v-if="deleteConfirm.message" :datetime="deleteConfirm.message.createdAt">
            {{ formattedDate(deleteConfirm.message.createdAt) }}
          </time>
          <div class="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" @click="deleteConfirm = null">{{ t('common.cancel') }}</Button>
            <Button type="button" size="sm" variant="destructive" @click="load('remove')">{{ label('confirmDelete') }}</Button>
          </div>
        </div>
        <AiSkillStatus v-if="skill || modelConfigRevision !== undefined || availability !== 'enabled'" :availability="availability" :skill="skill" :model-config-revision="modelConfigRevision" />
        <label v-if="skill?.explicitSelection && skill.enabled" class="flex items-center gap-2 text-sm">
          <input v-model="explicitSkill" type="checkbox" :disabled="busy !== null || availability !== 'enabled'" />
          {{ t('aiAvailability.selectExplicitly') }}
        </label>
        <p v-if="statusLabel" role="status">
          {{ statusLabel === 'quota' ? t(quotaRetry ? 'aiGroupDraft.quotaRetry' : 'aiGroupDraft.quota', {seconds: quotaRetry}) : label(statusLabel) }}
        </p>
        <template v-if="history">
          <p v-if="!notice && !history.messages.length" class="text-muted-foreground">{{ label('empty') }}</p>
          <article v-for="message in history.messages" :key="`${message.conversationId}:${message.id}`" class="grid gap-2 border-t border-border/60 pt-3">
            <time :datetime="message.createdAt" class="text-xs text-muted-foreground">{{ formattedDate(message.createdAt) }}</time>
            <Button v-if="!deleteConfirm && latestHistoricalMessageIds.get(message.conversationId) === message.id" type="button" size="sm" variant="outline" class="w-fit" :disabled="busy !== null" @click="askDelete(message)">
              {{ label('deleteHistoricalConversation') }}
            </Button>
            <p v-if="!message.advice" class="text-muted-foreground">{{ label('expired') }}</p>
            <template v-else>
              <p class="font-medium">{{ label(`risk.${message.advice.risk}`) }} · {{ label(`recommendation.${message.advice.recommendation}`) }}</p>
              <p class="text-xs text-muted-foreground">
                {{ t(message.advice.analysisMode === 'text_and_images' ? 'aiVision.textAndImages' : 'aiVision.textOnly') }}
              </p>
              <p class="whitespace-pre-wrap break-words">{{ message.advice.reason }}</p>
              <a v-if="message.advice.source" :href="sourceHref(message.advice.source)"
                target="_blank" rel="noopener noreferrer" class="w-fit text-primary underline underline-offset-4">
                {{ label('openSource') }}
              </a>
              <p v-if="message.modelVersion" class="break-all text-xs text-muted-foreground">
                {{ t('aiModelVersion') }} · {{ message.modelVersion }}
              </p>
              <p v-if="message.configRevision !== null" class="text-xs text-muted-foreground">
                {{ t('aiReplyConfigRevision', { revision: message.configRevision }) }}
              </p>
              <ul class="space-y-1">
                <li v-for="rule in message.advice.rules" :key="rule.id">
                  <a :href="rule.href" target="_blank" rel="noopener noreferrer" :title="rule.version" class="break-words text-primary underline underline-offset-4">
                    {{ t('moderationAdvice.rule', { id: rule.id, version: rule.version.slice(0, 8) }) }}
                  </a>
                </li>
              </ul>
              <div role="group" :aria-label="label('feedbackLabel')" class="flex flex-wrap gap-2">
                <Button
                  v-for="rating in moderationRatings"
                  :key="rating"
                  type="button"
                  size="sm"
                  :variant="message.rating === rating ? 'secondary' : 'outline'"
                  :aria-pressed="message.rating === rating"
                  :disabled="busy !== null"
                  @click="load({message, rating})"
                >
                  {{ label(`feedback.${rating}`) }}
                </Button>
              </div>
            </template>
          </article>
          <Button v-if="history.older.size && !deleteConfirm" type="button" size="sm" variant="ghost" :disabled="busy !== null" @click="load('older')">
            {{ t('chat.directMessage.loadOlder') }}
          </Button>
        </template>
      </template>
    </div>
  </section>
</template>
