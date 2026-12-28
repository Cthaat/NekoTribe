<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { v2ListMyGroups } from '@/api/v2/groups';
import { isB23SafeId } from '@/utils/b23-ai-reading';
import type { KnowledgeScope } from '@/api/v2/ai-knowledge';
import type { V2Group } from '@/types/v2';
import { watchKnowledgeVisibility } from '@/services/knowledge-visibility';
import type { GroupQuestionDraft } from '@/services/ai-writing-controller';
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
const conversation = ref<{ suspendGroup(): GroupQuestionDraft | undefined } | null>(null);
const groupDraft = ref<GroupQuestionDraft>();
const checking = ref(false);
const groupError = ref(false);
const hidden = ref(false);
let stopVisibility: (() => void) | undefined;
let unsubscribe: (() => void) | undefined;
let groupRequest: AbortController | undefined;
const scope = computed<KnowledgeScope>(() =>
  route.query.knowledge_scope === 'personal' || route.query.knowledge_scope === 'group'
    ? route.query.knowledge_scope : 'public'
);
const groupId = computed(() => {
  if (scope.value !== 'group') return undefined;
  const raw = route.query.group_id;
  const id = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : 0;
  return isB23SafeId(id) ? id : undefined;
});
const groupReady = computed(() => scope.value !== 'group' || groups.value.some(group => group.group_id === groupId.value));

async function loadGroups() {
  groupRequest?.abort();
  groups.value = [];
  checking.value = false;
  groupError.value = false;
  if (scope.value !== 'group' || hidden.value || auth.isIdentityChanging) return;
  checking.value = true;
  const current = new AbortController();
  groupRequest = current;
  try {
    const result: V2Group[] = [];
    for (let page = 1; ; page++) {
      const groupPage = await app.runWithContext(() => v2ListMyGroups({page,page_size:50}, current.signal));
      if (current.signal.aborted) return;
      result.push(...groupPage.items.filter(group => group.is_active === 1 && group.membership?.status === 'active'));
      if (!groupPage.meta?.has_next || !groupPage.items.length) break;
    }
    if (groupDraft.value && !result.some(group => group.group_id === groupId.value)) {
      groupDraft.value = undefined;
    }
    groups.value = result;
  } catch {
    if (!current.signal.aborted) groupError.value = true;
  } finally {
    if (!current.signal.aborted) checking.value = false;
  }
}

const scopeOrder: readonly KnowledgeScope[] = ['public', 'group', 'personal'];
const scopeTransition = ref<'tab-slide-forward' | 'tab-slide-back'>('tab-slide-forward');

function changeScope(next: KnowledgeScope, group?: number) {
  const prevIdx = scopeOrder.indexOf(scope.value);
  const nextIdx = scopeOrder.indexOf(next);
  if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
    scopeTransition.value = nextIdx > prevIdx ? 'tab-slide-forward' : 'tab-slide-back';
  }
  const query = { ...route.query };
  delete query.conversation;
  delete query.group_id;
  if (next === 'public') delete query.knowledge_scope;
  else query.knowledge_scope = next;
  if (next === 'group' && group !== undefined) query.group_id = String(group);
  return navigateTo({ path: route.path, query }, { replace: true });
}

onMounted(() => {
  unsubscribe = auth.subscribe(() => {
    groupDraft.value = undefined;
    void loadGroups();
  });
  stopVisibility = watchKnowledgeVisibility(document, window, next => {
    hidden.value = next;
    if (scope.value !== 'group') return;
    if (next) {
      const saved = conversation.value?.suspendGroup();
      if (saved && saved.groupId === groupId.value && !auth.isIdentityChanging) groupDraft.value = saved;
    }
    void loadGroups();
  });
});
watch(scope, () => void loadGroups());
watch([scope, groupId, () => route.query.conversation], () => {
  groupDraft.value = undefined;
}, { flush: 'sync' });
onBeforeUnmount(() => {
  stopVisibility?.();
  unsubscribe?.();
  groupRequest?.abort();
});
</script>

<template>
  <div class="space-y-0">
    <div class="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-3 pt-4 pb-0 sm:px-6 sm:pt-6">
      <Tabs
        :model-value="scope"
        @update:model-value="v => changeScope(String(v) as KnowledgeScope)"
      >
        <TabsList :aria-label="t('aiKnowledge.scope.label')">
          <TabsTrigger
            v-for="item in scopeOrder"
            :key="item"
            :value="item"
            class="flex-none px-3 text-sm font-medium"
          >
            {{ t(`aiKnowledge.scope.${item}`) }}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <div v-if="scope === 'group'" class="min-w-[180px]">
        <Select
          :model-value="groupId ? String(groupId) : undefined"
          @update:model-value="v => changeScope('group', Number(v) || undefined)"
        >
          <SelectTrigger class="h-9 w-full">
            <SelectValue :placeholder="t('aiKnowledge.scope.chooseGroup')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="group in groups"
              :key="group.group_id"
              :value="String(group.group_id)"
            >
              {{ group.name }}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
    </div>
    <Transition :name="scopeTransition" mode="out-in">
      <div :key="`${scope}:${groupId ?? ''}`">
        <AiConversation v-if="groupReady" ref="conversation" purpose="knowledge"
          :group-draft="scope === 'group' ? groupDraft : undefined" @draft-taken="groupDraft = undefined"
          :knowledge-scope="scope" :knowledge-group-id="groupId" />
        <p v-else-if="hidden || checking" role="status" class="mx-auto max-w-4xl px-4 py-4 text-sm text-muted-foreground">
          {{ t('aiKnowledge.scope.checking') }}
        </p>
        <p v-else-if="groupError" role="alert" class="mx-auto max-w-4xl px-4 py-4 text-sm">
          {{ t('aiKnowledge.scope.checkFailed') }}
          <button type="button" class="ml-2 font-medium text-primary underline" @click="loadGroups">{{ t('common.retry') }}</button>
        </p>
        <p v-else class="mx-auto max-w-4xl px-4 text-sm text-muted-foreground sm:px-6">{{ t('aiKnowledge.scope.groupRequired') }}</p>
      </div>
    </Transition>
  </div>
</template>
