<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { authQueueFor } from '@/services/auth-request-queue';
import {
  AlertCircle,
  Download,
  FileArchive,
  Loader2,
  RefreshCw
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import {
  v2B31CreateAccountExport,
  v2B31DownloadAccountExport,
  v2B31GetAccountExportStatus
} from '@/api/v2/b31-client';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import {
  B31_EXPORT_FORMATS,
  classifyB31Error,
  matchesB31ExportJob,
  type B31ExportFormat,
  type B31ExportJobRecord
} from '@/utils/b31-client';

const { t, locale } = useAppLocale();

const selectedFormat = ref<B31ExportFormat>('json');
const currentJob = ref<B31ExportJobRecord | null>(null);
const creating = ref(false);
const polling = ref(false);
const downloading = ref(false);
const errorBanner = ref<string | null>(null);

const auth = authQueueFor(useNuxtApp());
const busy = computed(() => creating.value || polling.value || downloading.value);
const active = computed(() => currentJob.value?.status === 'pending' || currentJob.value?.status === 'running');
let request: AbortController | undefined;
let unsubscribe: (() => void) | undefined;

function clearExport() {
  request?.abort();
  request = undefined;
  creating.value = polling.value = downloading.value = false;
  currentJob.value = null;
  selectedFormat.value = 'json';
  errorBanner.value = null;
}
onMounted(() => { unsubscribe = auth.subscribe(clearExport); });
onBeforeUnmount(() => { unsubscribe?.(); clearExport(); });

function begin() {
  if (busy.value || auth.isIdentityChanging) return;
  errorBanner.value = null;
  request = new AbortController();
  return request.signal;
}

async function startExport(): Promise<void> {
  if (active.value) return;
  const signal = begin();
  if (!signal) return;
  creating.value = true;
  try {
    const job = await v2B31CreateAccountExport(selectedFormat.value, { signal });
    if (signal.aborted) return;
    if (job.format !== selectedFormat.value) throw Error('B31_INVALID_EXPORT_JOB');
    currentJob.value = job;
    toast.success(t('b31.exports.created'));
  } catch (err) {
    if (signal.aborted) return;
    const kind = classifyB31Error(err);
    errorBanner.value = t(kind === 'conflict' ? 'b31.exports.activeConflict'
      : kind === 'unavailable' ? 'b31.common.unavailable' : 'b31.exports.createFailed');
    toast.error(errorBanner.value);
  } finally {
    if (!signal.aborted) creating.value = false;
  }
}

async function refreshStatus(recover = false): Promise<void> {
  const current = recover ? null : currentJob.value;
  if (!recover && !current) return;
  const signal = begin();
  if (!signal) return;
  polling.value = true;
  try {
    const job = await v2B31GetAccountExportStatus(current?.id ?? 'latest', { signal });
    if (signal.aborted) return;
    if (current && !matchesB31ExportJob(current, job)) throw Error('B31_EXPORT_CHANGED');
    currentJob.value = job;
    selectedFormat.value = job.format;
  } catch (err) {
    if (signal.aborted) return;
    const failure = err as { status?: number; statusCode?: number; data?: { code?: number } } | null;
    if (failure?.status === 404 || failure?.statusCode === 404 || failure?.data?.code === 40401) {
      currentJob.value = null;
      errorBanner.value = t('b31.exports.none');
    } else {
      errorBanner.value = t(classifyB31Error(err) === 'unavailable'
        ? 'b31.common.unavailable' : 'b31.exports.statusFailed');
    }
  } finally {
    if (!signal.aborted) polling.value = false;
  }
}

async function downloadExport(): Promise<void> {
  const job = currentJob.value;
  if (job?.status !== 'ready') return;
  const signal = begin();
  if (!signal) return;
  downloading.value = true;
  try {
    const blob = await v2B31DownloadAccountExport(job.id, { signal });
    if (signal.aborted) return;
    if (blob.size !== job.artifactBytes) throw Error('B31_EXPORT_LENGTH');
    const ext = job.format === 'markdown' ? 'md' : job.format;
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `nekotribe-export-${job.id}.${ext}`;
      anchor.click();
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch (err) {
    if (signal.aborted) return;
    const kind = classifyB31Error(err);
    if (kind === 'expired') currentJob.value = null;
    errorBanner.value = t(kind === 'expired' ? 'b31.exports.expired'
      : kind === 'conflict' ? 'b31.exports.notReady' : 'b31.exports.downloadFailed');
    toast.error(errorBanner.value);
  } finally {
    if (!signal.aborted) downloading.value = false;
  }
}

function formatTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(locale.value === 'zh' ? 'zh-CN' : 'en-US', {
    dateStyle: 'short',
    timeStyle: 'short'
  });
}
</script>

<template>
  <LiquidGlassSurface preset="island" class="grid gap-4 rounded-2xl p-5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <FileArchive class="h-4 w-4 text-primary" />
        <h3 class="text-sm font-semibold">{{ t('b31.exports.title') }}</h3>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <div class="inline-flex rounded-full bg-secondary/70 p-0.5">
          <button
            v-for="fmt in B31_EXPORT_FORMATS"
            :key="fmt"
            type="button"
            class="rounded-full px-2.5 py-1 text-xs font-medium uppercase"
            :class="selectedFormat === fmt ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground'"
            :disabled="busy || active"
            @click="selectedFormat = fmt"
          >
            {{ fmt }}
          </button>
        </div>
        <Button size="sm" variant="outline" :disabled="busy" @click="refreshStatus(true)">
          {{ t('b31.exports.recover') }}
        </Button>
        <Button size="sm" :disabled="busy || active" @click="startExport">
          <Loader2 v-if="creating" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
          {{ t(currentJob?.status === 'failed' ? 'b31.exports.again' : 'b31.exports.start') }}
        </Button>
      </div>
    </div>

    <div
      v-if="errorBanner"
      class="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/40 p-3 text-xs text-destructive"
      role="alert"
    >
      <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
      <span>{{ errorBanner }}</span>
    </div>

    <LiquidGlassSurface
      v-if="currentJob"
      preset="popover"
      class="flex flex-wrap items-center justify-between gap-3 rounded-xl p-3.5 text-xs"
    >
      <div class="space-y-0.5">
        <div class="font-medium">
          {{ currentJob.format.toUpperCase() }} · {{ t(`b31.exports.status.${currentJob.status}`) }}
        </div>
        <div v-if="currentJob.status === 'failed'" role="alert" class="text-destructive">
          {{ t('b31.exports.failure') }}
          <span v-if="currentJob.errorCode"> · {{ currentJob.errorCode }}</span>
          <time v-if="currentJob.failedAt" :datetime="currentJob.failedAt"> · {{ formatTs(currentJob.failedAt) }}</time>
        </div>
        <div v-else class="text-[11px] text-muted-foreground">
          {{ t('b31.exports.expiresAt', { time: formatTs(currentJob.expiresAt) }) }}
          <span v-if="currentJob.artifactBytes !== null"> · {{ currentJob.artifactBytes }} B</span>
        </div>
      </div>

      <div class="flex items-center gap-2">
        <Button size="sm" variant="outline" :disabled="busy" @click="refreshStatus()">
          <RefreshCw class="mr-1 h-3.5 w-3.5" />
          {{ t('b31.common.refresh') }}
        </Button>
        <Button
          v-if="currentJob.status === 'ready'"
          size="sm"
          :disabled="busy"
          @click="downloadExport"
        >
          <Download class="mr-1 h-3.5 w-3.5" />
          {{ t('b31.exports.download') }}
        </Button>
      </div>
    </LiquidGlassSurface>
  </LiquidGlassSurface>
</template>
