<!--
  B21 收藏夹筛选与管理栏（BookmarkCollectionsBar）：
  通过 `defineModel<B21BookmarkFilter>` 与父页双向同步当前筛选视图（全部 / 未归类 / 指定收藏夹 ID），
  提供收藏夹列表刷新、新建/编辑/删除弹窗及数量上限约束，并暴露 `refresh()` 供外部在变更后同步计数。
  内部结合 `AbortController`、单调序号 `requestCounter` 与 `authQueueFor` 修订号防止身份切换及并发竞态污染。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import {
  BookOpen,
  Bookmark,
  Code,
  Folder,
  Heart,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { authQueueFor } from '@/services/auth-request-queue';
import {
  B21_BOOKMARK_ICON_KEYS,
  B21_MAX_COLLECTIONS,
  isB21ConflictError,
  isB21UnavailableError,
  v2CreateBookmarkCollection,
  v2DeleteBookmarkCollection,
  v2ListBookmarkCollections,
  v2UpdateBookmarkCollection,
  validateBookmarkCollectionInput,
  type B21BookmarkFilter,
  type B21BookmarkIconKey,
  type V2BookmarkCollection
} from '@/api/v2/b21-bookmarks-revisions';

// 当前激活的收藏筛选器（'all' | 'unassigned' | collection_id）
const modelValue = defineModel<B21BookmarkFilter>({ default: 'all' });
const emit = defineEmits<{
  (e: 'collections-changed', collections: V2BookmarkCollection[]): void;
}>();

const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);

const collections = shallowRef<V2BookmarkCollection[]>([]);
const loading = ref(false);
const errorMessage = ref<string | null>(null);
const unavailable = ref(false);

const editorOpen = ref(false);
const editingCollection = ref<V2BookmarkCollection | null>(null);
const formName = ref('');
const formDescription = ref('');
const formIconKey = ref<B21BookmarkIconKey>('bookmark');
const formError = ref<string | null>(null);
const saving = ref(false);

const deleteTarget = ref<V2BookmarkCollection | null>(null);
const deleting = ref(false);

let requestController: AbortController | undefined;
let requestCounter = 0;
let stopAuth: (() => void) | undefined;

const iconComponents: Record<B21BookmarkIconKey, typeof Bookmark> = {
  bookmark: Bookmark,
  sparkles: Sparkles,
  code: Code,
  book: BookOpen,
  heart: Heart,
  folder: Folder
};

// 当前选中的具名收藏夹对象（处于 'all' / 'unassigned' 时为 null）
const selectedCollection = computed(() =>
  typeof modelValue.value === 'number'
    ? collections.value.find(item => item.collection_id === modelValue.value) ?? null
    : null
);

// 受 B21 单账号收藏夹总数配额限制
const canCreateMore = computed(() => collections.value.length < B21_MAX_COLLECTIONS);

function iconFor(key: B21BookmarkIconKey) {
  return iconComponents[key] ?? Bookmark;
}

/** 中止前一次未完成的列表拉取请求 */
function resetAbort(): void {
  requestController?.abort();
  requestController = undefined;
}

/**
 * 拉取当前用户的收藏夹列表并通知父级更新；
 * 若当前选中的收藏夹 ID 在最新列表中已不存在，则自动回落为 `'all'`。
 */
async function loadCollections(): Promise<void> {
  if (auth.isIdentityChanging) return;
  resetAbort();
  const controller = new AbortController();
  requestController = controller;
  const revision = auth.revision;
  const seq = ++requestCounter;
  // 校验请求未被更新的调用、身份切换或主动中止作废
  const valid = () =>
    requestController === controller &&
    seq === requestCounter &&
    revision === auth.revision &&
    !controller.signal.aborted;

  loading.value = true;
  errorMessage.value = null;
  unavailable.value = false;
  try {
    const items = await app.runWithContext(() =>
      v2ListBookmarkCollections({ signal: controller.signal })
    );
    if (!valid()) return;
    collections.value = items;
    // 防御已被他端删除的失效选中 ID
    if (
      typeof modelValue.value === 'number' &&
      !items.some(item => item.collection_id === modelValue.value)
    ) {
      modelValue.value = 'all';
    }
    emit('collections-changed', items);
  } catch (error) {
    if (!valid()) return;
    unavailable.value = isB21UnavailableError(error);
    errorMessage.value = unavailable.value
      ? t('b21.collections.unavailable')
      : error instanceof Error
        ? error.message
        : t('b21.collections.loadFailed');
  } finally {
    if (valid()) loading.value = false;
  }
}

/** 初始化空白表单并打开“新建收藏夹”弹窗 */
function openCreateDialog(): void {
  editingCollection.value = null;
  formName.value = '';
  formDescription.value = '';
  formIconKey.value = 'bookmark';
  formError.value = null;
  editorOpen.value = true;
}

/** 回填目标收藏夹元信息并打开“编辑收藏夹”弹窗 */
function openEditDialog(collection: V2BookmarkCollection): void {
  editingCollection.value = collection;
  formName.value = collection.name;
  formDescription.value = collection.description ?? '';
  formIconKey.value = collection.icon_key;
  formError.value = null;
  editorOpen.value = true;
}

/** 将前端输入校验错误码映射为国际化文案 */
function mapValidationMessage(errorCode: string): string {
  switch (errorCode) {
    case 'NAME_REQUIRED':
      return t('b21.collections.validation.nameRequired');
    case 'NAME_TOO_LONG':
      return t('b21.collections.validation.nameTooLong');
    case 'DESCRIPTION_TOO_LONG':
      return t('b21.collections.validation.descriptionTooLong');
    case 'CONTROL_CHARS':
      return t('b21.collections.validation.controlChars');
    default:
      return t('b21.collections.validation.invalid');
  }
}

/** 校验并提交新建/更新收藏夹请求；新建成功后自动选中新收藏夹并刷新列表 */
async function submitEditor(): Promise<void> {
  if (saving.value || auth.isIdentityChanging) return;
  const editing = editingCollection.value;
  const validation = validateBookmarkCollectionInput(
    {
      name: formName.value,
      description: formDescription.value,
      icon_key: formIconKey.value
    },
    editing ? 'update' : 'create'
  );
  if (!validation.ok) {
    formError.value = mapValidationMessage(validation.errorCode);
    return;
  }

  saving.value = true;
  formError.value = null;
  const revision = auth.revision;
  try {
    if (editing) {
      await app.runWithContext(() =>
        v2UpdateBookmarkCollection(editing.collection_id, validation.value)
      );
      if (revision !== auth.revision) return;
      toast.success(t('b21.collections.updated'));
    } else {
      const created = await app.runWithContext(() =>
        v2CreateBookmarkCollection(validation.value)
      );
      if (revision !== auth.revision) return;
      modelValue.value = created.collection_id;
      toast.success(t('b21.collections.created'));
    }
    editorOpen.value = false;
    await loadCollections();
  } catch (error) {
    if (revision !== auth.revision) return;
    if (isB21ConflictError(error)) {
      formError.value = t('b21.collections.conflict');
    } else if (isB21UnavailableError(error)) {
      formError.value = t('b21.collections.unavailable');
    } else {
      formError.value = error instanceof Error ? error.message : t('b21.collections.saveFailed');
    }
  } finally {
    if (revision === auth.revision) saving.value = false;
  }
}

/** 删除目标收藏夹；若当前正筛选该收藏夹，则重置回 `'all'` 视图并刷新列表 */
async function confirmDelete(): Promise<void> {
  const target = deleteTarget.value;
  if (!target || deleting.value || auth.isIdentityChanging) return;
  deleting.value = true;
  const revision = auth.revision;
  try {
    await app.runWithContext(() => v2DeleteBookmarkCollection(target.collection_id));
    if (revision !== auth.revision) return;
    if (modelValue.value === target.collection_id) {
      modelValue.value = 'all';
    }
    deleteTarget.value = null;
    toast.success(t('b21.collections.deleted'));
    await loadCollections();
  } catch (error) {
    if (revision !== auth.revision) return;
    toast.error(
      isB21UnavailableError(error)
        ? t('b21.collections.unavailable')
        : error instanceof Error
          ? error.message
          : t('b21.collections.deleteFailed')
    );
  } finally {
    if (revision === auth.revision) deleting.value = false;
  }
}

// 挂载时首次加载并订阅身份切换事件：切号后关闭弹窗、回到全部视图并重新拉取
onMounted(() => {
  stopAuth = auth.subscribe(() => {
    resetAbort();
    editorOpen.value = false;
    deleteTarget.value = null;
    modelValue.value = 'all';
    void loadCollections();
  });
  void loadCollections();
});

onBeforeUnmount(() => {
  stopAuth?.();
  resetAbort();
});

defineExpose({
  refresh: loadCollections
});
</script>

<template>
  <LiquidGlassSurface preset="island" class="grid gap-3 rounded-2xl p-3.5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <Bookmark class="size-4 text-primary" />
        <span class="text-xs font-semibold tracking-tight text-foreground">
          {{ t('b21.collections.title') }}
        </span>
      </div>
      <div class="flex items-center gap-1.5">
        <Button
          variant="ghost"
          size="sm"
          class="h-7 rounded-full px-2.5 text-xs"
          :disabled="loading"
          @click="loadCollections"
        >
          <Loader2 v-if="loading" class="size-3 animate-spin" />
          <RefreshCw v-else class="size-3" />
          <span>{{ t('common.refresh') }}</span>
        </Button>
        <Button
          variant="secondary"
          size="sm"
          class="h-7 rounded-full px-2.5 text-xs"
          :disabled="!canCreateMore || unavailable"
          @click="openCreateDialog"
        >
          <Plus class="size-3" />
          <span>{{ t('b21.collections.create') }}</span>
        </Button>
      </div>
    </div>

    <div
      v-if="errorMessage"
      role="status"
      class="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-background/60 px-3 py-2 text-xs text-muted-foreground"
    >
      <span>{{ errorMessage }}</span>
      <Button variant="ghost" size="sm" class="h-6 px-2 text-xs" @click="loadCollections">
        {{ t('common.retry') }}
      </Button>
    </div>

    <!-- 筛选标签页：全部 / 未归类 / 各自定义收藏夹 -->
    <div class="flex flex-wrap items-center gap-1.5" role="tablist" :aria-label="t('b21.collections.title')">
      <button
        type="button"
        role="tab"
        :aria-selected="modelValue === 'all'"
        class="pressable inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors"
        :class="modelValue === 'all' ? 'bg-primary text-primary-foreground' : 'bg-background/65 text-muted-foreground hover:text-foreground'"
        @click="modelValue = 'all'"
      >
        <span>{{ t('b21.collections.all') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        :aria-selected="modelValue === 'unassigned'"
        class="pressable inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors"
        :class="modelValue === 'unassigned' ? 'bg-primary text-primary-foreground' : 'bg-background/65 text-muted-foreground hover:text-foreground'"
        @click="modelValue = 'unassigned'"
      >
        <span>{{ t('b21.collections.unassigned') }}</span>
      </button>

      <button
        v-for="item in collections"
        :key="item.collection_id"
        type="button"
        role="tab"
        :aria-selected="modelValue === item.collection_id"
        class="pressable inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors"
        :class="modelValue === item.collection_id ? 'bg-primary text-primary-foreground' : 'bg-background/65 text-muted-foreground hover:text-foreground'"
        @click="modelValue = item.collection_id"
      >
        <component :is="iconFor(item.icon_key)" class="size-3.5 shrink-0" />
        <span class="max-w-[140px] truncate">{{ item.name }}</span>
        <span class="rounded-full bg-background/25 px-1.5 text-[10px] tabular-nums">
          {{ item.item_count }}
        </span>
      </button>
    </div>

    <!-- 选中具体收藏夹时展示简介以及编辑/删除快捷入口 -->
    <div
      v-if="selectedCollection"
      class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/50 bg-background/55 px-3 py-2 text-xs"
    >
      <div class="min-w-0 flex-1">
        <p class="font-medium text-foreground">{{ selectedCollection.name }}</p>
        <p v-if="selectedCollection.description" class="truncate text-muted-foreground">
          {{ selectedCollection.description }}
        </p>
      </div>
      <div class="flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          class="h-7 rounded-full px-2 text-xs"
          @click="openEditDialog(selectedCollection)"
        >
          <Pencil class="size-3" />
          <span>{{ t('b21.collections.edit') }}</span>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          class="h-7 rounded-full px-2 text-xs text-destructive hover:text-destructive"
          @click="deleteTarget = selectedCollection"
        >
          <Trash2 class="size-3" />
          <span>{{ t('b21.collections.delete') }}</span>
        </Button>
      </div>
    </div>
  </LiquidGlassSurface>

  <Dialog v-model:open="editorOpen">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>
          {{ editingCollection ? t('b21.collections.editTitle') : t('b21.collections.createTitle') }}
        </DialogTitle>
        <DialogDescription>
          {{ t('b21.collections.editorDescription') }}
        </DialogDescription>
      </DialogHeader>

      <div class="grid gap-3 py-1">
        <div class="grid gap-1.5">
          <label class="text-xs font-medium" for="b21-collection-name">
            {{ t('b21.collections.nameLabel') }}
          </label>
          <Input
            id="b21-collection-name"
            v-model="formName"
            maxlength="40"
            :placeholder="t('b21.collections.namePlaceholder')"
          />
        </div>

        <div class="grid gap-1.5">
          <label class="text-xs font-medium" for="b21-collection-description">
            {{ t('b21.collections.descriptionLabel') }}
          </label>
          <Textarea
            id="b21-collection-description"
            v-model="formDescription"
            maxlength="160"
            rows="2"
            :placeholder="t('b21.collections.descriptionPlaceholder')"
          />
        </div>

        <div class="grid gap-1.5">
          <span class="text-xs font-medium">{{ t('b21.collections.iconLabel') }}</span>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="key in B21_BOOKMARK_ICON_KEYS"
              :key="key"
              type="button"
              :aria-pressed="formIconKey === key"
              class="pressable inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors"
              :class="formIconKey === key ? 'border-primary bg-primary/15 text-primary' : 'border-border/60 text-muted-foreground hover:text-foreground'"
              @click="formIconKey = key"
            >
              <component :is="iconFor(key)" class="size-3.5" />
              <span>{{ key }}</span>
            </button>
          </div>
        </div>

        <p v-if="formError" role="alert" class="text-xs text-destructive">
          {{ formError }}
        </p>
      </div>

      <DialogFooter>
        <Button variant="secondary" :disabled="saving" @click="editorOpen = false">
          {{ t('common.cancel') }}
        </Button>
        <Button :disabled="saving" @click="submitEditor">
          <Loader2 v-if="saving" class="size-3.5 animate-spin" />
          <span>{{ editingCollection ? t('common.save') : t('b21.collections.create') }}</span>
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog
    :open="deleteTarget !== null"
    @update:open="value => { if (!value && !deleting) deleteTarget = null; }"
  >
    <DialogContent class="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle>{{ t('b21.collections.deleteTitle') }}</DialogTitle>
        <DialogDescription>{{ t('b21.collections.deleteDescription') }}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="secondary" :disabled="deleting" @click="deleteTarget = null">
          {{ t('common.cancel') }}
        </Button>
        <Button variant="destructive" :disabled="deleting" @click="confirmDelete">
          <Loader2 v-if="deleting" class="size-3.5 animate-spin" />
          <span>{{ t('b21.collections.delete') }}</span>
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
