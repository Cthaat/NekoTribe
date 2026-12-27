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
  type B23KnowledgeDocDetail,
  type B23KnowledgeDocMetadata
} from '@/utils/b23-ai-reading';
import { utf8ByteLength } from '@/utils/utf8';

const props = defineProps<{
  groupId: number;
}>();

const { t, locale } = useAppLocale();

const docs = ref<B23KnowledgeDocMetadata[]>([]);
const hasNext = ref(false);
const nextBeforeId = ref<number | null>(null);
const loadingList = ref(false);
const loadingMore = ref(false);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

const selectedDoc = ref<B23KnowledgeDocDetail | null>(null);
const creating = ref(false);
const titleDraft = ref('');
const contentDraft = ref('');
const saving = ref(false);
const deleting = ref(false);
const conflictBanner = ref(false);

let activeController: AbortController | null = null;

function cancelActive(): void {
  activeController?.abort();
  activeController = null;
}

onBeforeUnmount(cancelActive);

const titleBytes = computed(() => utf8ByteLength(titleDraft.value.trim()));
const contentBytes = computed(() => utf8ByteLength(contentDraft.value.trim()));
const formValid = computed(
  () =>
    titleDraft.value.trim().length > 0 &&
    contentDraft.value.trim().length > 0 &&
    titleBytes.value <= B23_DOC_TITLE_MAX_BYTES &&
    contentBytes.value <= B23_DOC_CONTENT_MAX_BYTES
);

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
    if (controller.signal.aborted) return;
    docs.value = loadMore ? [...docs.value, ...result.items] : result.items;
    hasNext.value = result.meta.has_next;
    nextBeforeId.value = result.meta.next_before_id;
  } catch (err) {
    if (controller.signal.aborted) return;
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

function startCreate(): void {
  selectedDoc.value = null;
  creating.value = true;
  conflictBanner.value = false;
  titleDraft.value = '';
  contentDraft.value = '';
}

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
