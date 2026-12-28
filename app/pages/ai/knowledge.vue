<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { v2ListMyGroups } from '@/api/v2/groups';
import { isB23SafeId } from '@/utils/b23-ai-reading';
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
  if (scope.value !== 'group' || auth.isIdentityChanging) return;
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
    groups.value = result;
  } catch { /* Empty selection is retained when membership is unavailable. */ }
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
  unsubscribe = auth.subscribe(() => void loadGroups());
  void loadGroups();
});
watch(scope, () => void loadGroups());
onBeforeUnmount(() => {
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
        <AiConversation v-if="groupReady" purpose="knowledge"
          :knowledge-scope="scope" :knowledge-group-id="groupId" />
        <p v-else class="mx-auto max-w-4xl px-4 text-sm text-muted-foreground sm:px-6">{{ t('aiKnowledge.scope.groupRequired') }}</p>
      </div>
    </Transition>
  </div>
</template>
