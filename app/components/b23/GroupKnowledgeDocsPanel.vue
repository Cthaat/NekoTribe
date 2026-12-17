<!--
  B23 群组知识库文档管理面板：
  - 负责按 `groupId` 分页拉取群组知识文档列表，并支持新建、查看/编辑与删除。
  - 通过 UTF-8 字节长度校验与服务端 `revision` 乐观锁处理并发编辑冲突（提示重新加载最新版本）。
  - 使用 `AbortController` 在群组切换或组件卸载时中止在途列表请求，避免跨群组竞态覆写。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertCircle,
  BookText,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Trash2
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import {
  v2CreateGroupKnowledgeDoc,
  v2DeleteGroupKnowledgeDoc,
  v2GetGroupKnowledgeDoc,
  v2ListGroupKnowledgeDocs,
  v2UpdateGroupKnowledgeDoc
} from '@/api/v2/b23-ai-reading';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  B23_DOC_CONTENT_MAX_BYTES,
  B23_DOC_TITLE_MAX_BYTES,
  classifyB23Error,
  utf8ByteLength,
  type B23KnowledgeDocDetail,
  type B23KnowledgeDocMetadata
} from '@/utils/b23-ai-reading';

const props = defineProps<{
  groupId: number;
}>();

const { t, locale } = useAppLocale();

// 列表分页状态与服务可用性/错误反馈
const docs = ref<B23KnowledgeDocMetadata[]>([]);
const hasNext = ref(false);
const nextBeforeId = ref<number | null>(null);
const loadingList = ref(false);
const loadingMore = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

// 当前编辑器状态：支持“新建草稿”与“编辑已选文档”两种模式，conflictBanner 标记 revision 冲突
const selectedDoc = ref<B23KnowledgeDocDetail | null>(null);
const creating = ref(false);
const titleDraft = ref('');
const contentDraft = ref('');
const saving = ref(false);
const deleting = ref(false);
const conflictBanner = ref(false);

// 跟踪最新一次列表拉取请求，确保切换 groupId 或刷新时取消旧请求
let activeController: AbortController | null = null;

/** 中止当前活跃的列表请求并清空引用。 */
function cancelActive(): void {
  activeController?.abort();
  activeController = null;
}

onBeforeUnmount(cancelActive);

// 后端按 UTF-8 字节上限约束标题与正文，表单合法性要求非空且不超限
const titleBytes = computed(() => utf8ByteLength(titleDraft.value.trim()));
const contentBytes = computed(() => utf8ByteLength(contentDraft.value.trim()));
const formValid = computed(
  () =>
    titleDraft.value.trim().length > 0 &&
    contentDraft.value.trim().length > 0 &&
    titleBytes.value <= B23_DOC_TITLE_MAX_BYTES &&
    contentBytes.value <= B23_DOC_CONTENT_MAX_BYTES
);

// 切换群组时重置编辑草稿与冲突状态，并重新拉取首屏知识文档列表
watch(
  () => props.groupId,
  () => {
    selectedDoc.value = null;
    creating.value = false;
    titleDraft.value = '';
    contentDraft.value = '';
    conflictBanner.value = false;
    void loadDocs(false);
  },
  { immediate: true }
);

/**
 * 分页加载群组知识文档列表。
 * `loadMore=true` 时基于 `nextBeforeId` 游标追加下一页；否则从头刷新。
 */
async function loadDocs(loadMore = false): Promise<void> {
  cancelActive();
  const controller = new AbortController();
  activeController = controller;
  unavailable.value = false;
  errorMessage.value = null;
  if (loadMore) {
    loadingMore.value = true;
  } else {
    loadingList.value = true;
  }

  try {
    const result = await v2ListGroupKnowledgeDocs(
      props.groupId,
      {
        limit: 20,
        ...(loadMore && nextBeforeId.value ? { before_id: nextBeforeId.value } : {})
      },
      { signal: controller.signal }
    );
    // 若已被后续请求中止则丢弃过时响应
    if (controller.signal.aborted) return;
    docs.value = loadMore ? [...docs.value, ...result.items] : result.items;
    hasNext.value = result.meta.has_next;
    nextBeforeId.value = result.meta.next_before_id;
  } catch (err) {
    if (controller.signal.aborted) return;
    // 按 B23 错误语义区分服务不可用、无权限与普通加载失败
    const kind = classifyB23Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b23.common.unavailable');
    } else if (kind === 'forbidden') {
      errorMessage.value = t('b23.common.forbidden');
    } else {
      errorMessage.value = t('b23.knowledge.loadFailed');
    }
  } finally {
    if (activeController === controller) activeController = null;
    loadingList.value = false;
    loadingMore.value = false;
  }
}

/** 拉取单篇知识文档详情并填充编辑器草稿，同时清除历史冲突横幅。 */
async function openDoc(docId: number): Promise<void> {
  conflictBanner.value = false;
  creating.value = false;
  try {
    const detail = await v2GetGroupKnowledgeDoc(props.groupId, docId);
    selectedDoc.value = detail;
    titleDraft.value = detail.title;
    contentDraft.value = detail.content;
  } catch (err) {
    const kind = classifyB23Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b23.common.unavailable');
    } else {
      toast.error(t('b23.knowledge.loadFailed'));
    }
  }
}

/** 进入新建文档模式，清空已选文档及草稿内容。 */
function startCreate(): void {
  selectedDoc.value = null;
  creating.value = true;
  conflictBanner.value = false;
  titleDraft.value = '';
  contentDraft.value = '';
}

/**
 * 提交创建或更新知识文档：
 * - 新建时将返回文档置顶并去重插入列表；
 * - 更新时携带当前 `revision` 校验版本，若服务端返回 `conflict` 则展示冲突提示引导重新加载。
 */
async function handleSave(): Promise<void> {
  if (!formValid.value || saving.value) return;
  saving.value = true;
  conflictBanner.value = false;
  try {
    if (creating.value || !selectedDoc.value) {
      const created = await v2CreateGroupKnowledgeDoc(props.groupId, {
        title: titleDraft.value,
        content: contentDraft.value
      });
      creating.value = false;
      selectedDoc.value = created;
      docs.value = [created, ...docs.value.filter(d => d.doc_id !== created.doc_id)];
      toast.success(t('b23.knowledge.created'));
      return;
    }

    const updated = await v2UpdateGroupKnowledgeDoc(
      props.groupId,
      selectedDoc.value.doc_id,
      {
        revision: selectedDoc.value.revision,
        title: titleDraft.value,
        content: contentDraft.value
      }
    );
    selectedDoc.value = updated;
    docs.value = docs.value.map(d => (d.doc_id === updated.doc_id ? updated : d));
    toast.success(t('b23.knowledge.updated'));
  } catch (err) {
    const kind = classifyB23Error(err);
    if (kind === 'conflict') {
      conflictBanner.value = true;
      toast.error(t('b23.knowledge.conflict'));
    } else if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b23.common.unavailable');
    } else {
      toast.error(t('b23.knowledge.saveFailed'));
    }
  } finally {
    saving.value = false;
  }
}

/** 按当前 `revision` 删除已选文档，成功后同步移除列表项并清空编辑区。 */
async function handleDelete(): Promise<void> {
  if (!selectedDoc.value || deleting.value) return;
  deleting.value = true;
  conflictBanner.value = false;
  try {
    await v2DeleteGroupKnowledgeDoc(
      props.groupId,
      selectedDoc.value.doc_id,
      selectedDoc.value.revision
    );
    const deletedId = selectedDoc.value.doc_id;
    docs.value = docs.value.filter(d => d.doc_id !== deletedId);
    selectedDoc.value = null;
    titleDraft.value = '';
    contentDraft.value = '';
    toast.success(t('b23.knowledge.deleted'));
  } catch (err) {
    const kind = classifyB23Error(err);
    if (kind === 'conflict') {
      conflictBanner.value = true;
      toast.error(t('b23.knowledge.conflict'));
    } else {
      toast.error(t('b23.knowledge.deleteFailed'));
    }
  } finally {
    deleting.value = false;
  }
}

/** 按当前应用语言格式化 ISO 时间戳，非法时间字符串直接回退原值。 */
function formatTs(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(locale.value === 'zh' ? 'zh-CN' : 'en-US', {
    dateStyle: 'short',
    timeStyle: 'short'
  });
}
</script>

<template>
  <div class="grid gap-4">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <BookText class="h-4 w-4 text-primary" />
        <h3 class="text-sm font-semibold">{{ t('b23.knowledge.title') }}</h3>
      </div>
      <div class="flex items-center gap-2">
        <Button size="sm" variant="outline" :disabled="loadingList" @click="loadDocs(false)">
          <RefreshCw class="mr-1.5 h-3.5 w-3.5" />
          {{ t('b23.channelDigest.refresh') }}
        </Button>
        <Button size="sm" :disabled="unavailable" @click="startCreate">
          <Plus class="mr-1.5 h-3.5 w-3.5" />
          {{ t('b23.knowledge.newDoc') }}
        </Button>
      </div>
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
      <div v-if="loadingList && docs.length === 0" class="flex justify-center py-6">
        <Loader2 class="h-5 w-5 animate-spin text-muted-foreground" />
      </div>

      <div v-else-if="docs.length === 0 && !creating" class="py-6 text-center text-sm text-muted-foreground">
        {{ t('b23.knowledge.empty') }}
      </div>

      <div v-else class="grid gap-2">
        <button
          v-for="doc in docs"
          :key="doc.doc_id"
          type="button"
          class="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-card/70 px-3.5 py-2.5 text-left transition hover:border-primary/40"
          :class="{ 'border-primary bg-accent/40': selectedDoc?.doc_id === doc.doc_id }"
          @click="openDoc(doc.doc_id)"
        >
          <div class="min-w-0">
            <div class="truncate text-sm font-medium">{{ doc.title }}</div>
            <div class="text-[11px] text-muted-foreground">
              rev {{ doc.revision }} · {{ formatTs(doc.updated_at) }}
            </div>
          </div>
        </button>

        <Button
          v-if="hasNext"
          size="sm"
          variant="outline"
          :disabled="loadingMore"
          @click="loadDocs(true)"
        >
          <Loader2 v-if="loadingMore" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
          {{ t('b23.knowledge.loadMore') }}
        </Button>
      </div>

      <!-- 文档编辑/新建抽屉卡片：含并发版本冲突恢复提示与字节计数校验 -->
      <LiquidGlassSurface
        v-if="creating || selectedDoc"
        preset="popover"
        class="space-y-3 rounded-2xl p-4"
      >
        <div
          v-if="conflictBanner && selectedDoc"
          class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
          role="alert"
        >
          <span>{{ t('b23.knowledge.conflict') }}</span>
          <Button size="sm" variant="outline" @click="openDoc(selectedDoc.doc_id)">
            {{ t('b23.knowledge.reloadLatest') }}
          </Button>
        </div>

        <div class="grid gap-1.5">
          <div class="flex items-center justify-between">
            <Label for="b23-doc-title" class="text-xs">{{ t('b23.knowledge.titleLabel') }}</Label>
            <span class="text-[11px] tabular-nums text-muted-foreground">
              {{ titleBytes }} / {{ B23_DOC_TITLE_MAX_BYTES }} B
            </span>
          </div>
          <Input id="b23-doc-title" v-model="titleDraft" />
        </div>

        <div class="grid gap-1.5">
          <div class="flex items-center justify-between">
            <Label for="b23-doc-content" class="text-xs">{{ t('b23.knowledge.contentLabel') }}</Label>
            <span class="text-[11px] tabular-nums text-muted-foreground">
              {{ contentBytes }} / {{ B23_DOC_CONTENT_MAX_BYTES }} B
            </span>
          </div>
          <Textarea id="b23-doc-content" v-model="contentDraft" rows="6" />
        </div>

        <div class="flex items-center justify-between gap-2 pt-1">
          <Button
            v-if="selectedDoc"
            size="sm"
            variant="destructive"
            :disabled="deleting || saving"
            @click="handleDelete"
          >
            <Trash2 class="mr-1.5 h-3.5 w-3.5" />
            {{ t('common.delete') }}
          </Button>
          <span v-else />
          <Button size="sm" :disabled="!formValid || saving" @click="handleSave">
            <Loader2 v-if="saving" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
            <Save v-else class="mr-1.5 h-3.5 w-3.5" />
            {{ creating ? t('b23.knowledge.createAction') : t('common.save') }}
          </Button>
        </div>
      </LiquidGlassSurface>
    </template>
  </div>
</template>
