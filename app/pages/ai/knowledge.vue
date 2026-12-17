<!--
  AI 知识库问答页面（/ai/knowledge）。
  基于 URL 查询参数（knowledge_scope、group_id）管理公开、群组与个人三种检索范围，
  在群组模式下自动分页拉取当前用户有效成员群组，就绪后以作用域+群组键控挂载 AiConversation 实例。
-->
<script setup lang="ts">
import { v2ListMyGroups } from '@/api/v2/groups';
import type { KnowledgeScope } from '@/api/v2/ai-knowledge';
import type { V2Group } from '@/types/v2';
import { authQueueFor } from '@/services/auth-request-queue';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';

definePageMeta({ layout: 'default' });
const { t } = useAppLocale();
const route = useRoute();
const app = useNuxtApp();
const auth = authQueueFor(app);
const groups = ref<V2Group[]>([]);
let unsubscribe: (() => void) | undefined;
let groupRequest: AbortController | undefined;
// 从 URL 查询参数派生知识库作用域，非法或未指定值统一回退为 public
const scope = computed<KnowledgeScope>(() =>
  route.query.knowledge_scope === 'personal' || route.query.knowledge_scope === 'group'
    ? route.query.knowledge_scope : 'public'
);
// 严格解析正安全整数形式的 group_id 查询参数，非法格式返回 undefined
const groupId = computed(() => {
  const raw = route.query.group_id;
  const id = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
});
// 非群组范围直接就绪；群组范围须确认所选 groupId 属于当前用户的有效成员群组，防止越权或失效群组查询
const groupReady = computed(() => scope.value !== 'group' || groups.value.some(group => group.group_id === groupId.value));

/** 在群组模式下分页拉取当前用户的全部活跃群组清单；新拉取前中止旧请求以避免切号或切页竞态 */
async function loadGroups() {
  groupRequest?.abort();
  groups.value = [];
  if (scope.value !== 'group' || auth.isIdentityChanging) return;
  const current = new AbortController();
  groupRequest = current;
  try {
    const result: V2Group[] = [];
    // 持续翻页拉取直至服务端声明无下一页或返回空页，仅保留启用且成员关系活跃的群组
    for (let page = 1; ; page++) {
      const groupPage = await app.runWithContext(() => v2ListMyGroups({page,page_size:50}, current.signal));
      if (current.signal.aborted) return;
      result.push(...groupPage.items.filter(group => group.is_active === 1 && group.membership?.status === 'active'));
      if (!groupPage.meta?.has_next || !groupPage.items.length) break;
    }
    groups.value = result;
  } catch { /* Empty selection is retained when membership is unavailable. */ }
}

/** 切换知识库作用域或目标群组：清除既有 conversation 会话参数并以 replace 方式同步 URL */
function changeScope(next: KnowledgeScope, group?: number) {
  const query = { ...route.query };
  delete query.conversation;
  delete query.group_id;
  // public 为默认作用域，不冗余写入查询串以保持 URL 简洁
  if (next === 'public') delete query.knowledge_scope;
  else query.knowledge_scope = next;
  if (next === 'group' && group !== undefined) query.group_id = String(group);
  return navigateTo({ path: route.path, query }, { replace: true });
}

onMounted(() => {
  // 鉴权身份变动时重拉群组清单，确保不会沿用旧账号的群组权限
  unsubscribe = auth.subscribe(() => void loadGroups());
  void loadGroups();
});
// 作用域切换进入/离开群组模式时重新同步群组清单
watch(scope, () => void loadGroups());
onBeforeUnmount(() => {
  unsubscribe?.();
  groupRequest?.abort();
});
</script>

<template>
  <div class="space-y-3">
    <!-- 顶部知识库作用域切换标签（公开/群组/个人）及群组模式下的目标群组下拉框 -->
    <div class="mx-auto flex max-w-[760px] flex-wrap items-center justify-between gap-3 px-3 pt-4 sm:px-6">
      <div
        role="tablist"
        :aria-label="t('aiKnowledge.scope.label')"
        class="inline-flex items-center gap-1 rounded-full bg-secondary p-1"
      >
        <button
          v-for="item in (['public', 'group', 'personal'] as const)"
          :key="item"
          type="button"
          role="tab"
          :aria-selected="scope === item"
          class="rounded-full px-3.5 py-1.5 text-[13px] transition-all duration-200"
          :class="scope === item ? 'bg-card font-semibold text-foreground shadow-xs dark:shadow-none' : 'font-medium text-muted-foreground hover:text-foreground'"
          @click="changeScope(item)"
        >
          {{ t(`aiKnowledge.scope.${item}`) }}
        </button>
      </div>
      <div v-if="scope === 'group'" class="min-w-[180px]">
        <Select
          :model-value="groupId ? String(groupId) : undefined"
          @update:model-value="v => changeScope('group', Number(v) || undefined)"
        >
          <SelectTrigger class="h-9 w-full rounded-full border-0 bg-secondary px-3.5 text-sm shadow-none">
            <SelectValue :placeholder="t('aiKnowledge.scope.chooseGroup')" />
          </SelectTrigger>
          <SelectContent class="rounded-2xl">
            <SelectItem
              v-for="group in groups"
              :key="group.group_id"
              :value="String(group.group_id)"
              class="rounded-xl"
            >
              {{ group.name }}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
    </div>
    <!-- 作用域就绪后以 scope:groupId 为 key 隔离重建对话组件；群组未选中时显示引导提示 -->
    <AiConversation v-if="groupReady" :key="`${scope}:${groupId ?? ''}`" purpose="knowledge"
      :knowledge-scope="scope" :knowledge-group-id="groupId" />
    <p v-else class="mx-auto max-w-[760px] px-4 text-sm text-muted-foreground sm:px-6">{{ t('aiKnowledge.scope.groupRequired') }}</p>
  </div>
</template>
