<!--
  B21 帖子收藏夹归属选择弹窗（BookmarkCollectionPickerDialog）：
  面向单条帖子（`postId`）展示用户全部收藏夹及其收录状态，支持逐项勾选加入/移出收藏夹与弹窗内快速新建收藏夹并自动收录；
  通过 `authQueueFor` 修订号与 `AbortController` 隔离账号切换或弹窗关闭引发的过期请求，并向上 emit `changed` 同步帖子的全局收藏态。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import {
  BookOpen,
  Bookmark,
  Check,
  Code,
  Folder,
  FolderPlus,
  Heart,
  Loader2,
  Plus,
  Sparkles
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { authQueueFor } from '@/services/auth-request-queue';
import {
  isB21ConflictError,
  isB21UnavailableError,
  v2AddPostToBookmarkCollection,
  v2CreateBookmarkCollection,
  v2ListBookmarkCollections,
  v2RemovePostFromBookmarkCollection,
  validateBookmarkCollectionInput,
  type B21BookmarkIconKey,
  type V2BookmarkCollection
} from '@/api/v2/b21-bookmarks-revisions';

const props = defineProps<{ postId: number }>();
const emit = defineEmits<{
  (e: 'changed', payload: { postId: number; isBookmarked?: boolean }): void;
}>();

const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);

const open = ref(false);
const collections = shallowRef<V2BookmarkCollection[]>([]);
const loading = ref(false);
const errorMessage = ref<string | null>(null);
// 正在执行收录/移出请求的收藏夹 ID 集合，用于单行防重点击与局部加载态
const pendingIds = ref(new Set<number>());

const quickName = ref('');
const quickError = ref<string | null>(null);
const creatingQuick = ref(false);

let currentController: AbortController | undefined;
let stopAuth: (() => void) | undefined;

// 服务端 icon_key 到 Lucide 图标组件的映射表
const iconComponents: Record<B21BookmarkIconKey, typeof Bookmark> = {
  bookmark: Bookmark,
  sparkles: Sparkles,
  code: Code,
  book: BookOpen,
  heart: Heart,
  folder: Folder
};

function iconFor(key: B21BookmarkIconKey) {
  return iconComponents[key] ?? Bookmark;
}

/** 中止在途请求并清空弹窗状态，在关闭弹窗、切换账号或卸载时调用 */
function clear(): void {
  currentController?.abort();
  currentController = undefined;
  collections.value = [];
  loading.value = false;
  errorMessage.value = null;
  pendingIds.value = new Set<number>();
}

/** 加载当前用户的收藏夹列表及 `props.postId` 在各收藏夹中的收录状态 */
async function loadCollections(): Promise<void> {
  if (!open.value || auth.isIdentityChanging) return;
  currentController?.abort();
  const controller = new AbortController();
  currentController = controller;
  const revision = auth.revision;
  const postId = props.postId;
  // 校验请求归属：确保仍是最新控制器、弹窗保持打开、身份与目标帖子均未切换
  const valid = () =>
    currentController === controller &&
    open.value &&
    revision === auth.revision &&
    postId === props.postId &&
    !controller.signal.aborted;

  loading.value = true;
  errorMessage.value = null;
  try {
    const items = await app.runWithContext(() =>
      v2ListBookmarkCollections({ postId, signal: controller.signal })
    );
    if (!valid()) return;
    collections.value = items;
  } catch (error) {
    if (!valid()) return;
    errorMessage.value = isB21UnavailableError(error)
      ? t('b21.collections.unavailable')
      : error instanceof Error
        ? error.message
        : t('b21.collections.loadFailed');
  } finally {
    if (valid()) loading.value = false;
  }
}

/** 切换目标帖子在指定收藏夹中的收录关系，并就地修正条目计数与通知父级同步书签状态 */
async function toggleMembership(item: V2BookmarkCollection): Promise<void> {
  const id = item.collection_id;
  if (pendingIds.value.has(id) || auth.isIdentityChanging) return;
  // 构造新 Set 触发响应式更新，仅锁定当前操作行
  const nextPending = new Set(pendingIds.value);
  nextPending.add(id);
  pendingIds.value = nextPending;

  const revision = auth.revision;
  const postId = props.postId;
  const wasInCollection = item.contains_post === true;
  try {
    const state = await app.runWithContext(() =>
      wasInCollection
        ? v2RemovePostFromBookmarkCollection(id, postId)
        : v2AddPostToBookmarkCollection(id, postId)
    );
    if (revision !== auth.revision || postId !== props.postId) return;
    // 依据服务端返回的最终归属状态与原状态差值更新 item_count（下限钳制为 0）
    collections.value = collections.value.map(candidate =>
      candidate.collection_id === id
        ? {
            ...candidate,
            contains_post: state.in_collection,
            item_count: Math.max(
              0,
              candidate.item_count + (state.in_collection === wasInCollection ? 0 : state.in_collection ? 1 : -1)
            )
          }
        : candidate
    );
    emit('changed', {
      postId,
      ...(typeof state.is_bookmarked === 'boolean' ? { isBookmarked: state.is_bookmarked } : {})
    });
  } catch (error) {
    if (revision !== auth.revision) return;
    toast.error(
      isB21UnavailableError(error)
        ? t('b21.collections.unavailable')
        : error instanceof Error
          ? error.message
          : t('b21.collections.toggleFailed')
    );
  } finally {
    const donePending = new Set(pendingIds.value);
    donePending.delete(id);
    pendingIds.value = donePending;
  }
}

/** 校验并快速新建收藏夹，创建成功后立即将当前帖子加入其中并重新拉取列表 */
async function createQuickCollection(): Promise<void> {
  if (creatingQuick.value || auth.isIdentityChanging) return;
  const validation = validateBookmarkCollectionInput({ name: quickName.value }, 'create');
  if (!validation.ok) {
    quickError.value = t('b21.collections.validation.invalid');
    return;
  }
  creatingQuick.value = true;
  quickError.value = null;
  const revision = auth.revision;
  const postId = props.postId;
  try {
    const created = await app.runWithContext(() => v2CreateBookmarkCollection(validation.value));
    if (revision !== auth.revision || postId !== props.postId) return;
    const state = await app.runWithContext(() =>
      v2AddPostToBookmarkCollection(created.collection_id, postId)
    );
    if (revision !== auth.revision || postId !== props.postId) return;
    quickName.value = '';
    toast.success(t('b21.collections.created'));
    emit('changed', {
      postId,
      ...(typeof state.is_bookmarked === 'boolean' ? { isBookmarked: state.is_bookmarked } : {})
    });
    await loadCollections();
  } catch (error) {
    if (revision !== auth.revision) return;
    quickError.value = isB21ConflictError(error)
      ? t('b21.collections.conflict')
      : isB21UnavailableError(error)
        ? t('b21.collections.unavailable')
        : error instanceof Error
          ? error.message
          : t('b21.collections.saveFailed');
  } finally {
    if (revision === auth.revision) creatingQuick.value = false;
  }
}

// 同步监听弹窗开关：打开即拉取，关闭即中止请求并释放旧状态
watch(
  open,
  value => {
    if (value) void loadCollections();
    else clear();
  },
  { flush: 'sync' }
);

// 弹窗处于打开态时若切换了目标 postId，重新拉取对应收录状态
watch(
  () => props.postId,
  () => {
    if (open.value) void loadCollections();
  }
);

// 订阅账号切换队列，身份变更时立即关闭弹窗并清空旧账号收藏夹数据
onMounted(() => {
  stopAuth = auth.subscribe(() => {
    open.value = false;
    clear();
  });
});

onBeforeUnmount(() => {
  stopAuth?.();
  clear();
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child>
      <slot name="trigger">
        <button
          type="button"
          class="pressable inline-flex items-center gap-1.5 rounded-xl bg-secondary px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
        >
          <FolderPlus class="size-3.5" />
          <span>{{ t('b21.collections.pickerButton') }}</span>
        </button>
      </slot>
    </DialogTrigger>

    <DialogContent class="max-h-[80vh] overflow-y-auto sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{{ t('b21.collections.pickerTitle') }}</DialogTitle>
        <DialogDescription>{{ t('b21.collections.pickerDescription') }}</DialogDescription>
      </DialogHeader>

      <!-- 快速新建收藏夹并立即收录当前帖子 -->
      <div class="flex items-center gap-2">
        <Input
          v-model="quickName"
          maxlength="40"
          :placeholder="t('b21.collections.quickCreatePlaceholder')"
          @keydown.enter.prevent="createQuickCollection"
        />
        <Button
          size="sm"
          class="shrink-0"
          :disabled="creatingQuick || !quickName.trim()"
          @click="createQuickCollection"
        >
          <Loader2 v-if="creatingQuick" class="size-3.5 animate-spin" />
          <Plus v-else class="size-3.5" />
          <span>{{ t('b21.collections.create') }}</span>
        </Button>
      </div>
      <p v-if="quickError" role="alert" class="text-xs text-destructive">
        {{ quickError }}
      </p>

      <div v-if="loading" class="flex items-center gap-2 py-4 text-xs text-muted-foreground" role="status">
        <Loader2 class="size-4 animate-spin" />
        <span>{{ t('common.loading') }}</span>
      </div>

      <div v-else-if="errorMessage" class="grid gap-2 py-2" role="status">
        <p class="text-xs text-muted-foreground">{{ errorMessage }}</p>
        <Button variant="outline" size="sm" class="w-fit" @click="loadCollections">
          {{ t('common.retry') }}
        </Button>
      </div>

      <p v-else-if="!collections.length" class="py-4 text-xs text-muted-foreground">
        {{ t('b21.collections.empty') }}
      </p>

      <ul v-else class="grid gap-1.5">
        <li v-for="item in collections" :key="item.collection_id">
          <button
            type="button"
            class="pressable flex w-full items-center justify-between gap-3 rounded-xl border border-border/50 bg-background/55 px-3 py-2.5 text-left text-sm transition-colors hover:bg-accent/60"
            :disabled="pendingIds.has(item.collection_id)"
            @click="toggleMembership(item)"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              <component :is="iconFor(item.icon_key)" class="size-4 shrink-0 text-primary" />
              <div class="min-w-0">
                <p class="truncate font-medium">{{ item.name }}</p>
                <p v-if="item.description" class="truncate text-xs text-muted-foreground">
                  {{ item.description }}
                </p>
              </div>
            </div>
            <span class="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
              <span class="tabular-nums">{{ item.item_count }}</span>
              <Loader2 v-if="pendingIds.has(item.collection_id)" class="size-4 animate-spin text-primary" />
              <span
                v-else
                class="flex size-5 items-center justify-center rounded-full border"
                :class="item.contains_post ? 'border-primary bg-primary text-primary-foreground' : 'border-border'"
              >
                <Check v-if="item.contains_post" class="size-3" />
              </span>
            </span>
          </button>
        </li>
      </ul>
    </DialogContent>
  </Dialog>
</template>
