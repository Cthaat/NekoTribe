<!--
  B13 媒体上传进度卡片（B13UploadProgressCard）：展示分片/直传上传的实时阶段文案、存储模式标签（S3/本地）、
  已传与总大小（MiB）及进度条，并向父组件透出 `retry`（失败且可重试时）与 `cancel`（未完成且允许取消时）事件。
-->
<script setup lang="ts">
import { computed } from 'vue';
import { RefreshCw, UploadCloud, X } from 'lucide-vue-next';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import type { B13UploadProgress } from '@/utils/b13-media-multipart';

const props = defineProps<{
  progress: B13UploadProgress;
  canCancel?: boolean;
}>();

const emit = defineEmits<{
  (e: 'cancel'): void;
  (e: 'retry'): void;
}>();

const { t } = useAppLocale();

/** 将上传状态机阶段映射为国际化描述文案，分片上传态附带已完成/总分片计数 */
const stageLabel = computed(() => {
  switch (props.progress.stage) {
    case 'hashing':
      return t('b13.media.stageHashing');
    case 'initializing':
      return t('b13.media.stageInitializing');
    case 'uploading-local':
      return t('b13.media.stageUploadingLocal');
    case 'uploading-parts':
      return t('b13.media.stageUploadingParts', {
        current: props.progress.completedParts,
        total: props.progress.totalParts
      });
    case 'completing':
      return t('b13.media.stageCompleting');
    case 'completed':
      return t('b13.media.stageCompleted');
    case 'failed':
      return t('b13.media.stageFailed');
  }
});

// 将进度比例钳制到 [0, 100] 整数百分比，避免浮点误差导致越界显示
const percentText = computed(() => {
  const pct = Math.max(0, Math.min(100, Math.round(props.progress.fraction * 100)));
  return `${pct}%`;
});

// 区分 S3 直传分片模式与服务端本地上传模式
const modeLabel = computed(() =>
  props.progress.mode === 's3'
    ? t('b13.media.modeS3')
    : t('b13.media.modeLocal')
);

/** 将字节数格式化为保留 1 位小数的 MiB 字符串 */
function formatMegabytes(bytes: number): string {
  return (Math.max(0, bytes) / (1024 * 1024)).toFixed(1);
}
</script>

<template>
  <LiquidGlassSurface
    preset="island"
    class="rounded-2xl border border-white/20 px-4 py-3 shadow-sm"
    role="status"
    aria-live="polite"
  >
    <div class="flex items-center justify-between gap-3">
      <div class="flex min-w-0 items-center gap-2.5">
        <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary">
          <UploadCloud class="size-4" aria-hidden="true" />
        </span>
        <div class="min-w-0">
          <div class="flex items-center gap-2">
            <span class="truncate text-xs font-semibold text-foreground">
              {{ progress.fileName }}
            </span>
            <LiquidGlassSurface
              v-if="progress.mode"
              preset="pill"
              class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium text-foreground/85"
            >
              {{ modeLabel }}
            </LiquidGlassSurface>
          </div>
          <p class="mt-0.5 text-[11px] text-muted-foreground">
            {{ stageLabel }}
            <span v-if="progress.totalBytes > 0" class="tabular-nums">
              · {{ formatMegabytes(progress.bytesSent) }} / {{ formatMegabytes(progress.totalBytes) }} MiB
            </span>
          </p>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-1.5">
        <span class="text-xs font-semibold tabular-nums text-foreground">
          {{ percentText }}
        </span>
        <button
          v-if="progress.stage === 'failed' && progress.retryable"
          type="button"
          class="pressable inline-flex size-7 items-center justify-center rounded-full bg-primary/15 text-primary hover:bg-primary/25"
          :aria-label="t('b13.media.retryUpload')"
          @click="emit('retry')"
        >
          <RefreshCw class="size-3.5" />
        </button>
        <button
          v-if="canCancel && progress.stage !== 'completed'"
          type="button"
          class="pressable inline-flex size-7 items-center justify-center rounded-full bg-secondary/80 text-muted-foreground hover:text-foreground"
          :aria-label="t('b13.media.cancelUpload')"
          @click="emit('cancel')"
        >
          <X class="size-3.5" />
        </button>
      </div>
    </div>

    <!-- 进度条轨道：至少保留 2% 可见宽度，失败态切换为警示色 -->
    <div class="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-secondary/70">
      <div
        class="h-full rounded-full motion-safe:transition-[width] motion-safe:duration-200 motion-reduce:transition-none"
        :class="progress.stage === 'failed' ? 'bg-destructive' : 'bg-primary'"
        :style="{ width: `${Math.max(2, Math.min(100, Math.round(progress.fraction * 100)))}%` }"
      />
    </div>

    <p v-if="progress.stage === 'failed' && progress.errorMessage" class="mt-1.5 text-[11px] text-destructive">
      {{ progress.errorMessage }}
    </p>
  </LiquidGlassSurface>
</template>
