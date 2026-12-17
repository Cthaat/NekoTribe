<!--
  文件职责：聊天消息多条件筛选栏组件，支持按关键词、发件人与本地日期区间过滤频道或私信消息。
  核心流程：收集筛选字段 -> 提交时校验日期顺序及关键词 UTF-8 字节上限 -> 将结束日期转为次日零点构建左闭右开 UTC 时间区间并向上派发。
  上下游交互：嵌入 ChatRoom.vue 的频道搜索区与私信抽屉搜索区；向上派发 search(filters | null)，派发 null 表示清空条件回归常规消息流。
-->
<script setup lang="ts">
import { ref, watch } from 'vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ChatMessageFilters } from '@/api/v2/chat';

/** 组件入参：可选发件人列表与外部带入的初始搜索关键词 */
const props = defineProps<{ senders: { id: number; label: string }[]; initialKeyword?: string }>();
/** 组件事件：派发有效筛选条件，或派发 null 以退出搜索过滤态 */
const emit = defineEmits<{ search: [filters: ChatMessageFilters | null] }>();
const { t } = useAppLocale();
const keyword = ref(props.initialKeyword ?? '');
// 同步外部预设关键词变化（例如从全局搜索跳转带入）
watch(() => props.initialKeyword, value => { keyword.value = value ?? ''; });
const sender = ref<number | ''>('');
const start = ref('');
const end = ref('');
const error = ref<'rangeError' | 'keywordError' | null>(null);

/**
 * 校验并提交筛选条件。
 * 校验规则：开始日期不得晚于结束日期；关键词 UTF-8 字节长度不得超过 400（与后端校验对齐）。
 * 时间区间转换：end_at 使用结束日期次日 00:00:00 的 ISO 字符串，确保包含结束日期当天全天消息。
 */
function submit() {
  const q = keyword.value.trim();
  error.value = start.value && end.value && start.value > end.value ? 'rangeError'
    : new TextEncoder().encode(q).length > 400 ? 'keywordError' : null;
  if (error.value) return;
  const from = start.value ? new Date(`${start.value}T00:00:00`) : null;
  const through = end.value ? new Date(`${end.value}T00:00:00`) : null;
  if (through) through.setDate(through.getDate() + 1);
  const filters: ChatMessageFilters = {
    q: q || undefined,
    sender_id: sender.value || undefined,
    start_at: from?.toISOString(),
    end_at: through?.toISOString(),
  };
  // 所有条件均为空时派发 null，让上游恢复完整消息视图而非发起空过滤请求
  emit('search', Object.values(filters).some(Boolean) ? filters : null);
}

/** 重置全部筛选输入与错误提示并通知父级退出搜索状态 */
function clear() {
  keyword.value = start.value = end.value = '';
  sender.value = '';
  error.value = null;
  emit('search', null);
}
</script>

<template>
  <form class="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] items-end gap-2 border-b bg-background px-4 py-3" @submit.prevent="submit">
    <label class="min-w-0 space-y-1 text-xs font-medium">
      {{ t('chat.messageSearch.keyword') }}
      <Input v-model="keyword" :placeholder="t('chat.searchPlaceholder')" maxlength="400" />
    </label>
    <label class="min-w-0 space-y-1 text-xs font-medium">
      {{ t('chat.messageSearch.sender') }}
      <select v-model="sender" class="h-9 w-full rounded-md border border-input bg-background px-2 text-sm">
        <option value="">{{ t('chat.messageSearch.allSenders') }}</option>
        <option v-for="option in senders" :key="option.id" :value="option.id">{{ option.label }}</option>
      </select>
    </label>
    <label class="min-w-0 space-y-1 text-xs font-medium">
      {{ t('chat.messageSearch.start') }}
      <Input v-model="start" type="date" />
    </label>
    <label class="min-w-0 space-y-1 text-xs font-medium">
      {{ t('chat.messageSearch.end') }}
      <Input v-model="end" type="date" />
    </label>
    <p v-if="error" class="col-span-full text-xs text-destructive" role="alert">{{ t(`chat.messageSearch.${error}`) }}</p>
    <div class="col-span-full flex justify-end gap-2">
      <Button type="button" size="sm" variant="ghost" @click="clear">{{ t('chat.messageSearch.clear') }}</Button>
      <Button type="submit" size="sm">{{ t('chat.messageSearch.submit') }}</Button>
    </div>
  </form>
</template>
