<!--
  B31 账号数据导出面板：
  - 支持用户选择导出格式（如 json/markdown 等）、创建异步导出任务、手动刷新任务状态及触发浏览器文件下载。
  - 对并发导出冲突（activeConflict）、制品未就绪（notReady）及链接过期（expired）提供分类型错误提示；过期时自动同步最新任务状态。
-->
<script setup lang="ts">
import { ref } from 'vue';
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
  type B31ExportFormat,
  type B31ExportJobRecord
} from '@/utils/b31-client';

const { t, locale } = useAppLocale();

// 导出格式选择、当前活跃任务记录与各阶段防重入加载态
const selectedFormat = ref<B31ExportFormat>('json');
const currentJob = ref<B31ExportJobRecord | null>(null);
const creating = ref(false);
const polling = ref(false);
const downloading = ref(false);
const errorBanner = ref<string | null>(null);

/** 发起新的账号数据导出任务；若已有进行中任务则按 conflict 语义展示冲突提示。 */
async function startExport(): Promise<void> {
  if (creating.value) return;
  creating.value = true;
  errorBanner.value = null;
  try {
    currentJob.value = await v2B31CreateAccountExport(selectedFormat.value);
    toast.success(t('b31.exports.created'));
  } catch (err) {
    const kind = classifyB31Error(err);
    if (kind === 'conflict') {
      errorBanner.value = t('b31.exports.activeConflict');
    } else if (kind === 'unavailable') {
      errorBanner.value = t('b31.common.unavailable');
    } else {
      errorBanner.value = t('b31.exports.createFailed');
    }
    toast.error(errorBanner.value);
  } finally {
    creating.value = false;
  }
}

/** 主动轮询当前导出任务的状态、文件大小及过期时间。 */
async function refreshStatus(): Promise<void> {
  if (!currentJob.value || polling.value) return;
  polling.value = true;
  errorBanner.value = null;
  try {
    currentJob.value = await v2B31GetAccountExportStatus(currentJob.value.id);
  } catch (err) {
    const kind = classifyB31Error(err);
    errorBanner.value =
      kind === 'unavailable'
        ? t('b31.common.unavailable')
        : t('b31.exports.statusFailed');
  } finally {
    polling.value = false;
  }
}

/**
 * 拉取已就绪导出任务的二进制 Blob 并通过临时 Object URL 触发本地下载。
 * 若下载返回 expired 错误，自动调用 `refreshStatus()` 同步任务最新状态。
 */
async function downloadExport(): Promise<void> {
  if (!currentJob.value || downloading.value) return;
  downloading.value = true;
  errorBanner.value = null;
  try {
    const blob = await v2B31DownloadAccountExport(currentJob.value.id);
    // 将 markdown 格式映射为标准 .md 扩展名，其他格式沿用自身后缀
    const ext = currentJob.value.format === 'markdown' ? 'md' : currentJob.value.format;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `nekotribe-export-${currentJob.value.id}.${ext}`;
    anchor.click();
    // 触发下载后立即释放临时对象 URL 防止内存泄漏
    URL.revokeObjectURL(url);
  } catch (err) {
    const kind = classifyB31Error(err);
    if (kind === 'expired') {
      errorBanner.value = t('b31.exports.expired');
      await refreshStatus();
    } else if (kind === 'conflict') {
      errorBanner.value = t('b31.exports.notReady');
    } else {
      errorBanner.value = t('b31.exports.downloadFailed');
    }
    toast.error(errorBanner.value);
  } finally {
    downloading.value = false;
  }
}

/** 将导出任务的 ISO 过期时间格式化为本地可读日期时间。 */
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
    <!-- 顶部标题栏：格式切换胶囊与发起导出操作 -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <FileArchive class="h-4 w-4 text-primary" />
        <h3 class="text-sm font-semibold">{{ t('b31.exports.title') }}</h3>
      </div>

      <div class="flex items-center gap-2">
        <div class="inline-flex rounded-full bg-secondary/70 p-0.5">
          <button
            v-for="fmt in B31_EXPORT_FORMATS"
            :key="fmt"
            type="button"
            class="rounded-full px-2.5 py-1 text-xs font-medium uppercase"
            :class="selectedFormat === fmt ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground'"
            @click="selectedFormat = fmt"
          >
            {{ fmt }}
          </button>
        </div>
        <Button size="sm" :disabled="creating" @click="startExport">
          <Loader2 v-if="creating" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
          {{ t('b31.exports.start') }}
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

    <!-- 当前导出任务状态卡片：仅在 status === 'ready' 时开放下载按钮 -->
    <LiquidGlassSurface
      v-if="currentJob"
      preset="popover"
      class="flex flex-wrap items-center justify-between gap-3 rounded-xl p-3.5 text-xs"
    >
      <div class="space-y-0.5">
        <div class="font-medium">
          {{ currentJob.format.toUpperCase() }} · {{ t(`b31.exports.status.${currentJob.status}`) }}
        </div>
        <div class="text-[11px] text-muted-foreground">
          {{ t('b31.exports.expiresAt', { time: formatTs(currentJob.expiresAt) }) }}
          <span v-if="currentJob.artifactBytes !== null"> · {{ currentJob.artifactBytes }} B</span>
        </div>
      </div>

      <div class="flex items-center gap-2">
        <Button size="sm" variant="outline" :disabled="polling" @click="refreshStatus">
          <RefreshCw class="mr-1 h-3.5 w-3.5" />
          {{ t('b31.common.refresh') }}
        </Button>
        <Button
          v-if="currentJob.status === 'ready'"
          size="sm"
          :disabled="downloading"
          @click="downloadExport"
        >
          <Download class="mr-1 h-3.5 w-3.5" />
          {{ t('b31.exports.download') }}
        </Button>
      </div>
    </LiquidGlassSurface>
  </LiquidGlassSurface>
</template>
