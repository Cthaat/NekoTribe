<!--
  文件职责：群组管理审计日志分页面板，展示群组内关键管理动作、操作者、关联目标与可展开详情载荷。
  核心流程：挂载时订阅全局认证状态队列并拉取第 1 页审计日志 -> 结合 AbortController 与 auth.revision 守卫防止竞态与跨身份串染 -> 校验返回条目均归属当前 groupId。
  上下游交互：调用 v2ListGroupAuditLogs 获取后端分页数据，接入 authQueueFor(app) 感知登录态切换或退出并立即进入过期失效态。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { v2ListGroupAuditLogs } from '@/api/v2/groups';
import { Button } from '@/components/ui/button';
import { authQueueFor } from '@/services/auth-request-queue';
import type { V2GroupAuditEntry } from '@/types/v2';

const props = defineProps<{ groupId: number }>();
const { t } = useAppLocale();
const app = useNuxtApp();
/** 全局认证请求队列：用于读取身份代次 revision 并监听登录态变更 */
const auth = authQueueFor(app);
const items = shallowRef<V2GroupAuditEntry[]>([]);
const page = ref(1);
const hasNext = ref(false);
const loading = ref(false);
/** 面板异常提示：failed 表示请求失败可重试；expired 表示认证身份已变更需重新进入 */
const notice = ref<'failed' | 'expired' | null>(null);
let current: AbortController | undefined;
let stopListening: (() => void) | undefined;

/** 中止当前在途请求并清空已加载日志数据与分页标志 */
function clear() {
  current?.abort();
  current = undefined;
  items.value = [];
  hasNext.value = false;
  loading.value = false;
}

/**
 * 分页拉取指定页码的群组审计日志。
 * 通过比对 current 引用与 auth.revision 避免并发翻页或身份切换造成的旧响应回写，
 * 并显式校验每条记录的 group_id 与当前群组一致，阻断跨群数据泄漏。
 */
async function load(nextPage: number) {
  if (loading.value || notice.value === 'expired' || auth.isIdentityChanging) return;
  clear();
  const request = new AbortController();
  const revision = auth.revision;
  const stillCurrent = () => current === request && revision === auth.revision;
  current = request;
  loading.value = true;
  notice.value = null;
  page.value = nextPage;
  try {
    const result = await app.runWithContext(() => v2ListGroupAuditLogs(props.groupId, nextPage, request.signal));
    if (!stillCurrent()) return;
    // 防御性作用域校验：确保后端返回日志全部属于当前查看的群组
    if (result.items.some(item => item.group_id !== props.groupId)) throw Error('Invalid audit scope');
    items.value = result.items;
    hasNext.value = result.meta?.has_next === true;
  } catch {
    if (stillCurrent()) notice.value = 'failed';
  } finally {
    if (stillCurrent()) loading.value = false;
  }
}

// 挂载时注册认证变更监听（登出/切号立即作废视图）并加载首页审计记录
onMounted(() => {
  stopListening = auth.subscribe(() => {
    clear();
    notice.value = 'expired';
  });
  void load(1);
});
// 卸载时取消认证监听并中止未完成请求
onBeforeUnmount(() => {
  stopListening?.();
  clear();
});
</script>

<template>
  <div class="grid gap-3">
    <p v-if="loading" role="status">{{ t('groups.audit.loading') }}</p>
    <p v-else-if="notice" role="status">{{ t(`groups.audit.${notice}`) }}</p>
    <p v-else-if="!items.length">{{ t('groups.audit.empty') }}</p>
    <ul v-else class="grid gap-2">
      <li v-for="entry in items" :key="entry.log_id" class="grid gap-1 rounded-md border p-3 text-sm">
        <strong class="break-all">{{ entry.action }}</strong>
        <span>{{ t('groups.audit.actor', { id: entry.actor_id }) }}</span>
        <time :datetime="entry.created_at">{{ entry.created_at }}</time>
        <span v-if="entry.target_user_id != null">{{ t('groups.audit.user', { id: entry.target_user_id }) }}</span>
        <span v-if="entry.target_post_id != null">{{ t('groups.audit.post', { id: entry.target_post_id }) }}</span>
        <span v-if="entry.target_comment_id != null">{{ t('groups.audit.comment', { id: entry.target_comment_id }) }}</span>
        <details v-if="entry.details != null">
          <summary>{{ t('groups.audit.details') }}</summary>
          <pre class="mt-2 whitespace-pre-wrap break-all">{{ typeof entry.details === 'string' ? entry.details : JSON.stringify(entry.details, null, 2) }}</pre>
        </details>
      </li>
    </ul>
    <!-- 分页与失败重试控制条：认证失效态下隐藏所有交互按钮 -->
    <div v-if="notice !== 'expired'" class="flex flex-wrap gap-2">
      <Button v-if="notice === 'failed'" variant="outline" @click="load(page)">{{ t('groups.audit.retry') }}</Button>
      <Button v-if="page > 1" variant="outline" :disabled="loading" @click="load(page - 1)">{{ t('groups.audit.previous') }}</Button>
      <Button v-if="hasNext" variant="outline" :disabled="loading" @click="load(page + 1)">{{ t('groups.audit.next') }}</Button>
    </div>
  </div>
</template>
