<!--
  帖子草稿管理弹窗组件：展示并管理当前用户（公共广场或指定群组）的帖子草稿与定时发布队列。
  支持草稿游标分页加载、恢复编辑、跨群组草稿就地修改、设置/取消定时发布及删除操作，
  并通过 AbortController 与认证版本（authRevision）校验确保切换账号或群组作用域时不会串数据。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { v2DeletePostDraft, v2ListPostDrafts, v2SavePostDraft, v2SchedulePostDraft, v2UnschedulePostDraft } from '@/api/v2/post-drafts';
import type { V2PostDraft } from '@/types/v2';
import { markdownExcerpt, validMarkdownBody } from '@/utils/post-markdown';
import { usePreferenceStore } from '@/stores/user';

// groupId 为 0 表示公共发帖作用域，非 0 表示指定群组作用域
const props = defineProps<{ groupId: number }>();
// 弹窗显隐双向绑定；resume 将同作用域草稿回填编辑器，removed 通知父级清理已删草稿状态
const open = defineModel<boolean>('open', {required:true});
const emit = defineEmits<{ resume: [draft: V2PostDraft]; removed: [id: number] }>();
const { t, locale } = useAppLocale();
const app = useNuxtApp();
const preferences = usePreferenceStore();
// 草稿列表、游标分页标记及内联定时/跨群组编辑状态
const items = ref<V2PostDraft[]>([]);
const next = ref<number | null>(null);
const at = ref('');
const scheduling = ref<number | null>(null);
const includeGroups = ref(false);
const editing = ref<number | null>(null);
const editContent = ref('');
const busy = ref(false);
const failed = ref(false);
// 当前进行中的草稿接口请求控制器，用于重置或切换作用域时主动取消
let request: AbortController | undefined;

// 当处于公共作用域且勾选“包含群组草稿”时传 null 拉取全部草稿，否则按当前 groupId 过滤
const groupScope = computed(() => props.groupId === 0 && includeGroups.value ? null : props.groupId);
// 将本地 datetime-local 输入转换为合法的未来 ISO 时间，早于当前时间则视为无效
const timeToSchedule = computed(() => {
  const time = new Date(at.value);
  return Number.isFinite(time.getTime()) && time.getTime() > Date.now() ? time.toISOString() : null;
});

/** 按当前界面语言格式化草稿更新时间与定时发布时间。 */
function dateLabel(value: string): string {
  return new Date(value).toLocaleString(locale.value,{dateStyle:'medium',timeStyle:'short'});
}

/** 中止在途请求并重置列表、内联表单与错误状态。 */
function reset() {
  request?.abort();
  request = undefined;
  items.value = [];
  next.value = scheduling.value = null;
  editing.value = null;
  editContent.value = '';
  at.value = '';
  failed.value = busy.value = false;
}

/**
 * 串行化草稿异步请求执行器：
 * 绑定当前请求实例、弹窗显隐、群组作用域和 authRevision，防止并发或身份切换后的过期响应回写状态。
 */
async function run(work: (signal: AbortSignal, current: () => boolean) => Promise<void>) {
  if (!open.value || busy.value || !preferences.isLoggedIn) return;
  const revision = preferences.authRevision();
  const group = groupScope.value;
  const controller = new AbortController();
  request = controller;
  busy.value = true;
  failed.value = false;
  // 闭包校验回调：确认本次异步任务返回时仍属于当前弹窗、作用域与登录态
  const current = () => request === controller && open.value && group === groupScope.value && preferences.isAuthCurrent(revision);
  try { await app.runWithContext(() => work(controller.signal, current)); }
  catch { if (current()) failed.value = true; }
  finally { if (request === controller) { request = undefined; busy.value = false; } }
}

/** 加载草稿列表；more=true 时使用 next_before_id 游标追加下一页。 */
function load(more = false) {
  return run(async (signal,current) => {
    const group = groupScope.value;
    const page = await v2ListPostDrafts(group,more ? next.value : null,signal);
    if (!current()) return;
    // 防御性校验：指定群组作用域时拒绝混入其它群组的草稿数据
    if (group !== null && page.items.some(draft => (draft.payload.group_id ?? 0) !== group)) throw new Error('Invalid draft scope');
    items.value = more ? [...items.value,...page.items] : page.items;
    next.value = page.next_before_id;
  });
}

/**
 * 恢复草稿：同作用域草稿直接派发 resume 回填外层发帖框并关闭弹窗；
 * 跨群组草稿无法直接写入当前发帖器，改为在弹窗内展开内联文本框编辑。
 */
function restore(draft: V2PostDraft) {
  if (busy.value || draft.status === 'published') return;
  if ((draft.payload.group_id ?? 0) !== props.groupId) {
    editing.value = draft.draft_id;
    editContent.value = draft.payload.markdown ?? draft.payload.content;
    scheduling.value = null;
    return;
  }
  emit('resume',draft);
  open.value = false;
}

/** 保存跨群组草稿的内联修改；Markdown 草稿需同步重算摘要字段 content。 */
function saveOtherGroupDraft(draft: V2PostDraft) {
  return run(async (signal,current) => {
    const markdown = draft.payload.markdown === undefined ? undefined : editContent.value;
    const content = markdown === undefined ? editContent.value : markdownExcerpt(markdown);
    const result = await v2SavePostDraft({...draft.payload,content,markdown},draft.draft_id,signal);
    if (!current()) return;
    items.value = items.value.map(item => item.draft_id === draft.draft_id ? result : item);
    editing.value = null;
  });
}

/** 展开指定草稿的定时发布时间选择器，并收起可能开启的内联编辑框。 */
function openSchedule(id: number) {
  editing.value = null;
  scheduling.value = id;
  at.value = '';
}

/** 提交定时发布（date 非空）或取消定时发布（date 为 null），并用服务端结果原地更新条目。 */
function updateSchedule(draft: V2PostDraft, date: string | null) {
  return run(async (signal,current) => {
    const result = date ? await v2SchedulePostDraft(draft.draft_id,date,signal) : await v2UnschedulePostDraft(draft.draft_id,signal);
    if (!current()) return;
    items.value = items.value.map(item => item.draft_id === draft.draft_id ? result : item);
    scheduling.value = null;
  });
}

/** 经用户二次确认后删除指定草稿，并通知父组件同步状态。 */
function remove(draft: V2PostDraft) {
  if (!globalThis.confirm(t('post.drafts.confirmDelete'))) return;
  return run(async (signal,current) => {
    await v2DeletePostDraft(draft.draft_id,signal);
    if (!current()) return;
    items.value = items.value.filter(item => item.draft_id !== draft.draft_id);
    emit('removed',draft.draft_id);
  });
}

// 弹窗打开或群组筛选范围变化时重置旧数据并重新拉取
watch([open, groupScope], ([visible]) => {
  reset();
  if (visible) void load();
});
// 登录用户或会话变化时同步清空并关闭弹窗，避免旧账号草稿短暂暴露
watch([() => preferences.preferences.user.id,() => preferences.preferences.authSession?.sessionId], () => {
  reset();
  includeGroups.value = false;
  open.value = false;
}, {flush:'sync'});
onBeforeUnmount(reset);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="gap-4 sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ t('post.drafts.title') }}</DialogTitle>
        <DialogDescription>{{ t('post.drafts.description') }}</DialogDescription>
      </DialogHeader>
      <!-- 公共发帖器下允许按需展开查看所有群组的草稿 -->
      <label v-if="groupId === 0" class="flex w-fit items-center gap-2 text-sm">
        <input v-model="includeGroups" type="checkbox" />{{ t('post.drafts.includeGroups') }}
      </label>
      <!-- 草稿卡片滚动区：包含加载/空态提示、操作栏、内联定时与跨群组编辑表单 -->
      <div class="max-h-[55vh] space-y-2 overflow-y-auto">
        <p v-if="busy && !items.length" class="text-sm text-muted-foreground" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="!items.length && !failed" class="text-sm text-muted-foreground">{{ t('post.drafts.empty') }}</p>
        <article v-for="draft in items" :key="draft.draft_id" class="space-y-2 rounded-lg border p-3">
          <div class="flex flex-wrap items-center justify-between gap-1">
            <p class="text-sm font-medium">
              {{ t(`post.drafts.status.${draft.status}`) }}
              <span v-if="groupId === 0 && draft.payload.group_id" class="text-muted-foreground"> · {{ t('post.drafts.groupPost') }}</span>
            </p>
            <p class="text-xs text-muted-foreground">{{ dateLabel(draft.updated_at) }}</p>
          </div>
          <p class="line-clamp-2 whitespace-pre-wrap break-words text-sm">{{ draft.payload.content.trim() || t('post.drafts.emptyContent') }}</p>
          <p v-if="draft.scheduled_at && draft.status === 'scheduled'" class="text-xs text-muted-foreground">
            {{ t('post.drafts.publishAt', {time:dateLabel(draft.scheduled_at)}) }}
          </p>
          <p v-if="draft.last_error" role="status" class="text-xs text-destructive">{{ t(`post.drafts.error.${draft.last_error}`) }}</p>
          <div class="flex flex-wrap gap-1">
            <Button v-if="draft.status !== 'published'" type="button" size="sm" variant="outline" :disabled="busy" @click="restore(draft)">{{ t('post.drafts.resume') }}</Button>
            <Button v-if="draft.status !== 'published'" type="button" size="sm" variant="ghost" :disabled="busy" @click="openSchedule(draft.draft_id)">{{ t('post.drafts.schedule') }}</Button>
            <Button v-if="draft.status === 'scheduled'" type="button" size="sm" variant="ghost" :disabled="busy" @click="updateSchedule(draft,null)">{{ t('post.drafts.unschedule') }}</Button>
            <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="remove(draft)">{{ t('common.delete') }}</Button>
          </div>
          <!-- 定时发布本地时间输入区 -->
          <div v-if="scheduling === draft.draft_id" class="flex flex-wrap items-end gap-2">
            <label class="flex min-w-48 flex-1 flex-col gap-1 text-xs">
              {{ t('post.drafts.localDate') }}
              <Input v-model="at" type="datetime-local" :disabled="busy" />
            </label>
            <Button type="button" size="sm" :disabled="busy || !timeToSchedule" @click="timeToSchedule && updateSchedule(draft,timeToSchedule)">{{ t('post.drafts.confirmSchedule') }}</Button>
            <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="scheduling = null">{{ t('common.cancel') }}</Button>
          </div>
          <!-- 跨群组草稿的内联内容编辑区 -->
          <div v-if="editing === draft.draft_id" class="space-y-2">
            <Textarea v-model="editContent" :aria-label="t('post.drafts.editing')" :disabled="busy" rows="4" />
            <Button type="button" size="sm" :disabled="busy || (draft.payload.markdown !== undefined && !validMarkdownBody(editContent))"
              @click="saveOtherGroupDraft(draft)">{{ t('post.drafts.save') }}</Button>
            <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="editing = null">{{ t('common.cancel') }}</Button>
          </div>
        </article>
      </div>
      <p v-if="failed" class="text-sm text-destructive" role="alert">{{ t('post.drafts.retry') }}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <Button v-if="next !== null" type="button" variant="outline" :disabled="busy" @click="load(true)">{{ t('post.drafts.more') }}</Button>
        <Button type="button" variant="outline" :disabled="busy" @click="load()">{{ t('common.refresh') }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
