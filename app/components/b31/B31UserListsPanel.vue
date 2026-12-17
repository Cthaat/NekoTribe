<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  AlertCircle,
  Check,
  ListChecks,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  UserMinus,
  UserPlus,
  X
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import {
  v2B31AddUserListMember,
  v2B31CreateUserList,
  v2B31DeleteUserList,
  v2B31GetUserListTimeline,
  v2B31ListUserLists,
  v2B31RemoveUserListMember,
  v2B31UpdateUserList
} from '@/api/v2/b31-client';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import SpringSegmentedControl from '@/components/motion/SpringSegmentedControl.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  B31_LIST_VISIBILITIES,
  B31_MAX_LISTS_PER_USER,
  B31_MAX_LIST_DESC_CHARS,
  B31_MAX_LIST_NAME_CHARS,
  classifyB31Error,
  type B31ListVisibility,
  type B31ThreadPostRecord,
  type B31UserListRecord
} from '@/utils/b31-client';

const { t } = useAppLocale();

const lists = ref<B31UserListRecord[]>([]);
const selectedList = ref<B31UserListRecord | null>(null);
const timeline = ref<B31ThreadPostRecord[]>([]);
const loading = ref(false);
const loadingTimeline = ref(false);
const creating = ref(false);
const mutating = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

const nameInput = ref('');
const descInput = ref('');
const visInput = ref<B31ListVisibility>('private');
const memberUserIdInput = ref('');
const editingListId = ref<number | null>(null);
const editNameInput = ref('');

let controller: AbortController | null = null;

function cancelActive(): void {
  controller?.abort();
  controller = null;
}

onBeforeUnmount(cancelActive);

const canCreate = computed(
  () =>
    !creating.value &&
    !unavailable.value &&
    nameInput.value.trim().length > 0 &&
    Array.from(nameInput.value.trim()).length <= B31_MAX_LIST_NAME_CHARS &&
    Array.from(descInput.value.trim()).length <= B31_MAX_LIST_DESC_CHARS
);

async function loadLists(): Promise<void> {
  cancelActive();
  const next = new AbortController();
  controller = next;
  loading.value = true;
  unavailable.value = false;
  errorMessage.value = null;

  try {
    lists.value = await v2B31ListUserLists({ signal: next.signal });
  } catch (err) {
    if (next.signal.aborted) return;
    const kind = classifyB31Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b31.common.unavailable');
    } else {
      errorMessage.value = t('b31.lists.loadFailed');
    }
  } finally {
    if (controller === next) controller = null;
    loading.value = false;
  }
}

onMounted(() => {
  void loadLists();
});

async function selectList(list: B31UserListRecord): Promise<void> {
  selectedList.value = list;
  loadingTimeline.value = true;
  try {
    timeline.value = await v2B31GetUserListTimeline(list.id);
  } catch {
    timeline.value = [];
    toast.error(t('b31.lists.timelineFailed'));
  } finally {
    loadingTimeline.value = false;
  }
}

async function handleCreateList(): Promise<void> {
  if (!canCreate.value) return;
  creating.value = true;
  try {
    const created = await v2B31CreateUserList({
      name: nameInput.value,
      description: descInput.value,
      visibility: visInput.value
    });
    lists.value = [...lists.value, created];
    nameInput.value = '';
    descInput.value = '';
    toast.success(t('b31.lists.created'));
  } catch (err) {
    const kind = classifyB31Error(err);
    toast.error(
      kind === 'validation'
        ? t('b31.lists.validationError')
        : t('b31.lists.saveFailed')
    );
  } finally {
    creating.value = false;
  }
}

async function handleDeleteList(listId: number): Promise<void> {
  if (mutating.value) return;
  mutating.value = true;
  try {
    await v2B31DeleteUserList(listId);
    lists.value = lists.value.filter(item => item.id !== listId);
    if (selectedList.value?.id === listId) {
      selectedList.value = null;
      timeline.value = [];
    }
    toast.success(t('b31.lists.deleted'));
  } catch {
    toast.error(t('b31.lists.saveFailed'));
  } finally {
    mutating.value = false;
  }
}

async function handleRenameList(item: B31UserListRecord): Promise<void> {
  if (mutating.value) return;
  const nextName = editNameInput.value.trim();
  if (!nextName || Array.from(nextName).length > B31_MAX_LIST_NAME_CHARS) {
    toast.error(t('b31.lists.validationError'));
    return;
  }
  if (nextName === item.name) {
    editingListId.value = null;
    return;
  }
  mutating.value = true;
  try {
    const updated = await v2B31UpdateUserList(item.id, { name: nextName });
    lists.value = lists.value.map(entry =>
      entry.id === updated.id ? updated : entry
    );
    if (selectedList.value?.id === updated.id) selectedList.value = updated;
    editingListId.value = null;
    toast.success(t('common.save'));
  } catch {
    toast.error(t('b31.lists.saveFailed'));
  } finally {
    mutating.value = false;
  }
}

async function handleMemberAction(add: boolean): Promise<void> {
  if (!selectedList.value || mutating.value) return;
  const uid = Number(memberUserIdInput.value.trim());
  if (!Number.isInteger(uid) || uid <= 0) {
    toast.error(t('b31.lists.invalidUserId'));
    return;
  }
  mutating.value = true;
  try {
    const updated = add
      ? await v2B31AddUserListMember(selectedList.value.id, uid)
      : await v2B31RemoveUserListMember(selectedList.value.id, uid);
    selectedList.value = updated;
    lists.value = lists.value.map(item =>
      item.id === updated.id ? updated : item
    );
    memberUserIdInput.value = '';
    timeline.value = await v2B31GetUserListTimeline(updated.id);
    toast.success(add ? t('b31.lists.memberAdded') : t('b31.lists.memberRemoved'));
  } catch (err) {
    const kind = classifyB31Error(err);
    toast.error(
      kind === 'validation'
        ? t('b31.lists.memberBlockedOrLimit')
        : t('b31.lists.saveFailed')
    );
  } finally {
    mutating.value = false;
  }
}
</script>

<template>
  <LiquidGlassSurface preset="island" class="grid gap-4 rounded-xl p-5">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <ListChecks class="h-4 w-4 text-primary" />
        <h3 class="text-sm font-semibold tabular-nums">
          {{ t('b31.lists.title') }} ({{ lists.length }}/{{ B31_MAX_LISTS_PER_USER }})
        </h3>
      </div>
      <Button size="sm" variant="outline" :disabled="loading" @click="loadLists">
        <RefreshCw class="mr-1.5 h-3.5 w-3.5" />
        {{ t('b31.common.refresh') }}
      </Button>
    </div>

    <div
      v-if="errorMessage"
      class="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/40 p-3.5 text-sm"
      :class="unavailable ? 'text-muted-foreground' : 'text-destructive'"
      role="alert"
    >
      <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
      <span>{{ errorMessage }}</span>
    </div>

    <template v-else>
      <form class="grid gap-2 sm:grid-cols-[1fr_1fr_auto_auto]" @submit.prevent="handleCreateList">
        <Input
          v-model="nameInput"
          class="h-8 text-xs"
          :placeholder="t('b31.lists.namePlaceholder')"
        />
        <Input
          v-model="descInput"
          class="h-8 text-xs"
          :placeholder="t('b31.lists.descriptionPlaceholder')"
        />
        <SpringSegmentedControl
          :model-value="visInput"
          :options="B31_LIST_VISIBILITIES.map(vis => ({ value: vis, label: t(`b31.lists.visibility.${vis}`) }))"
          :aria-label="t('b31.lists.title')"
          @update:model-value="v => (visInput = v as B31ListVisibility)"
        />
        <Button type="submit" size="sm" :disabled="!canCreate">
          <Plus class="mr-1 h-3.5 w-3.5" />
          {{ t('b31.lists.create') }}
        </Button>
      </form>

      <div v-if="loading && lists.length === 0" class="flex justify-center py-4">
        <Loader2 class="h-5 w-5 animate-spin text-muted-foreground" />
      </div>

      <div v-else-if="lists.length === 0" class="py-4 text-center text-xs text-muted-foreground">
        {{ t('b31.lists.empty') }}
      </div>

      <div v-else class="grid gap-2">
        <div
          v-for="item in lists"
          :key="item.id"
          class="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-card/70 px-3 py-2"
          :class="{ 'border-primary bg-accent/40': selectedList?.id === item.id }"
        >
          <form
            v-if="editingListId === item.id"
            class="flex min-w-0 flex-1 items-center gap-1.5"
            @submit.prevent="handleRenameList(item)"
          >
            <Input
              v-model="editNameInput"
              class="h-7 flex-1 text-xs"
              :placeholder="t('b31.lists.namePlaceholder')"
            />
            <Button
              type="submit"
              size="icon"
              variant="ghost"
              class="size-7"
              :disabled="mutating"
              :aria-label="t('common.save')"
            >
              <Check class="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              class="size-7"
              :aria-label="t('common.cancel')"
              @click="editingListId = null"
            >
              <X class="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </form>
          <button
            v-else
            type="button"
            class="min-w-0 flex-1 text-left"
            @click="selectList(item)"
          >
            <div class="truncate text-sm font-medium">
              {{ item.name }}
              <span class="ml-1.5 text-[11px] font-normal tabular-nums text-muted-foreground">
                {{ t(`b31.lists.visibility.${item.visibility}`) }} · {{ item.memberCount }}
              </span>
            </div>
            <p v-if="item.description" class="truncate text-xs text-muted-foreground">
              {{ item.description }}
            </p>
          </button>
          <div class="flex shrink-0 items-center gap-0.5">
            <Button
              v-if="editingListId !== item.id"
              size="icon"
              variant="ghost"
              class="size-8"
              :disabled="mutating"
              :aria-label="t('common.save')"
              @click="editingListId = item.id; editNameInput = item.name"
            >
              <Pencil class="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              class="size-8"
              :disabled="mutating"
              :aria-label="t('common.delete')"
              @click="handleDeleteList(item.id)"
            >
              <Trash2 class="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>

      <div
        v-if="selectedList"
        class="space-y-3 rounded-lg border border-border bg-background p-4"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-semibold tabular-nums">
            {{ selectedList.name }} — {{ t('b31.lists.membersLabel', { count: selectedList.memberCount }) }}
          </span>
          <div class="flex items-center gap-1.5">
            <Input
              v-model="memberUserIdInput"
              inputmode="numeric"
              class="h-8 w-32 text-xs"
              :placeholder="t('b31.lists.userIdPlaceholder')"
            />
            <Button size="sm" variant="outline" :disabled="mutating" @click="handleMemberAction(true)">
              <UserPlus class="mr-1 h-3.5 w-3.5" />
              {{ t('b31.lists.addMember') }}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              :disabled="mutating"
              :aria-label="t('common.remove')"
              :title="t('common.remove')"
              @click="handleMemberAction(false)"
            >
              <UserMinus class="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div v-if="loadingTimeline" class="flex justify-center py-4">
          <Loader2 class="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
        <div v-else-if="timeline.length === 0" class="text-xs text-muted-foreground">
          {{ t('b31.lists.emptyTimeline') }}
        </div>
        <div v-else class="space-y-2">
          <div
            v-for="post in timeline"
            :key="post.id"
            class="rounded-xl border border-border/50 bg-card/60 p-2.5 text-xs"
          >
            <div class="mb-1 text-[11px] text-muted-foreground">
              #{{ post.id }} · @{{ post.authorId }}
            </div>
            <p class="whitespace-pre-wrap">{{ post.content }}</p>
          </div>
        </div>
      </div>
    </template>
  </LiquidGlassSurface>
</template>
