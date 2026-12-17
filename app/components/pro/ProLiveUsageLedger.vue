<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { Download, RefreshCw } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import SpringNumberRoll from '@/components/motion/SpringNumberRoll.vue';
import SpringStatefulButton, { type StatefulButtonPhase } from '@/components/motion/SpringStatefulButton.vue';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import {
  v2DownloadAccountExport,
  v2GetAccountUsage,
  type AccountExportFormat,
  type AccountUsage
} from '@/api/v2/users';

const props = withDefaults(
  defineProps<{
    title?: string;
    subtitle?: string;
    heroHeading?: boolean;
  }>(),
  {
    title: undefined,
    subtitle: undefined,
    heroHeading: false
  }
);

const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
const preferences = usePreferenceStore();

const usage = ref<AccountUsage | null>(null);
const loading = ref(false);
const failed = ref(false);
const downloadFailed = ref(false);

const refreshPhase = ref<StatefulButtonPhase>('idle');
const exportPhase = ref<Record<AccountExportFormat, StatefulButtonPhase>>({
  json: 'idle',
  markdown: 'idle'
});

let readController: AbortController | undefined;
const activeDownload = shallowRef<AbortController>();
let unsubscribe: (() => void) | undefined;
const timers = new Set<number>();

function scheduleReset(fn: () => void, ms: number) {
  if (!import.meta.client) return;
  const id = window.setTimeout(() => {
    timers.delete(id);
    fn();
  }, ms);
  timers.add(id);
}

function clearTimers() {
  if (!import.meta.client) return;
  for (const id of timers) {
    window.clearTimeout(id);
  }
  timers.clear();
}

async function load(manual = false) {
  readController?.abort();
  const job = new AbortController();
  readController = job;
  loading.value = true;
  failed.value = false;
  if (manual) refreshPhase.value = 'loading';
  try {
    const result = await app.runWithContext(() => v2GetAccountUsage(job.signal));
    if (!job.signal.aborted) {
      usage.value = result;
      if (manual) {
        refreshPhase.value = 'done';
        scheduleReset(() => {
          refreshPhase.value = 'idle';
        }, 1400);
      }
    }
  } catch {
    if (!job.signal.aborted) {
      failed.value = true;
      if (manual) refreshPhase.value = 'idle';
    }
  } finally {
    if (readController === job) loading.value = false;
  }
}

function reset() {
  clearTimers();
  readController?.abort();
  activeDownload.value?.abort();
  activeDownload.value = undefined;
  usage.value = null;
  failed.value = false;
  downloadFailed.value = false;
  loading.value = false;
  refreshPhase.value = 'idle';
  exportPhase.value = { json: 'idle', markdown: 'idle' };
}

async function download(format: AccountExportFormat) {
  if (activeDownload.value || auth.isIdentityChanging) return;
  const job = new AbortController();
  activeDownload.value = job;
  downloadFailed.value = false;
  exportPhase.value[format] = 'loading';
  try {
    const file = await app.runWithContext(() => v2DownloadAccountExport(format, job.signal));
    if (job.signal.aborted) return;
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = `nekotribe-account.${format === 'json' ? 'json' : 'md'}`;
    link.click();
    scheduleReset(() => URL.revokeObjectURL(url), 1000);
    exportPhase.value[format] = 'done';
    scheduleReset(() => {
      exportPhase.value[format] = 'idle';
    }, 1500);
  } catch {
    if (!job.signal.aborted) {
      downloadFailed.value = true;
      exportPhase.value[format] = 'idle';
    }
  } finally {
    if (activeDownload.value === job) activeDownload.value = undefined;
  }
}

function reloadForSession() {
  reset();
  if (preferences.isLoggedIn && !auth.isIdentityChanging) {
    void load(false);
  }
}

onMounted(() => {
  unsubscribe = auth.subscribe(reloadForSession);
  reloadForSession();
});

watch(() => preferences.isLoggedIn, reloadForSession);

onBeforeUnmount(() => {
  unsubscribe?.();
  reset();
});

const quotaAvailable = computed(() => {
  const q = usage.value?.ai_quota;
  return Boolean(q && q.used_units !== null && q.limit_units !== null);
});

const mediaKB = computed(() => {
  const bytes = usage.value?.media.bytes ?? 0;
  return bytes > 0 ? Math.max(1, Math.round(bytes / 1024)) : 0;
});
</script>

<template>
  <section class="space-y-4">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <component
          :is="props.heroHeading ? 'h2' : 'h3'"
          class="font-editorial font-medium text-foreground"
          :class="props.heroHeading
            ? 'text-[28px] leading-[1.2] tracking-[-0.02em] sm:text-[34px]'
            : 'text-[22px] leading-[1.25] tracking-[-0.015em] sm:text-2xl'"
        >
          {{ props.title ?? t('account.proPricing.usage.title') }}
        </component>
        <p class="max-w-2xl text-sm leading-relaxed text-muted-foreground">
          {{ props.subtitle ?? t('account.proPricing.usage.subtitle') }}
        </p>
      </div>

      <SpringStatefulButton
        v-if="preferences.isLoggedIn"
        :phase="refreshPhase"
        :idle-label="t('account.proPricing.usage.refresh')"
        :loading-label="t('account.proPricing.usage.refreshing')"
        :done-label="t('account.proPricing.usage.refreshed')"
        variant="outline"
        :disabled="loading && refreshPhase !== 'loading'"
        @click="load(true)"
      >
        <template #idle-icon>
          <RefreshCw class="size-3.5 text-muted-foreground" aria-hidden="true" />
        </template>
      </SpringStatefulButton>
    </div>

    <div class="overflow-hidden rounded-lg border border-border bg-background">
      <div
        v-if="!preferences.isLoggedIn"
        class="px-6 py-5 text-sm text-muted-foreground"
      >
        {{ t('account.proPricing.usage.loginHint') }}
      </div>

      <div
        v-else-if="failed && !usage"
        role="alert"
        class="flex flex-wrap items-center justify-between gap-3 px-6 py-5"
      >
        <p class="text-sm text-destructive">{{ t('account.resources.loadFailed') }}</p>
        <Button variant="outline" size="sm" @click="load(true)">
          {{ t('common.retry') }}
        </Button>
      </div>

      <template v-else>
        <dl class="grid divide-y divide-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          <!-- AI Quota -->
          <div class="space-y-1.5 p-6">
            <dt class="text-xs font-medium tracking-[0.02em] text-muted-foreground">
              {{ t('account.resources.quota') }}
            </dt>
            <dd v-if="loading && !usage" class="h-8 w-24 rounded bg-muted/50 motion-safe:animate-pulse" />
            <dd v-else-if="quotaAvailable && usage?.ai_quota" class="space-y-1">
              <div class="flex items-baseline gap-1.5 text-[28px] font-semibold leading-none tracking-[-0.025em] text-foreground tabular-nums">
                <SpringNumberRoll :value="usage.ai_quota.used_units ?? 0" />
                <span class="text-base font-normal text-muted-foreground">/</span>
                <SpringNumberRoll :value="usage.ai_quota.limit_units ?? 0" />
                <span class="text-xs font-normal text-muted-foreground">
                  {{ t('account.proPricing.usage.quotaUnit') }}
                </span>
              </div>
              <p class="text-xs text-muted-foreground tabular-nums">
                {{ t('account.proPricing.usage.quotaWindow', { seconds: usage.ai_quota.window_seconds }) }}
              </p>
            </dd>
            <dd v-else class="text-sm font-medium text-muted-foreground">
              {{ t('account.resources.unavailable') }}
            </dd>
          </div>

          <!-- Media Storage -->
          <div class="space-y-1.5 p-6">
            <dt class="text-xs font-medium tracking-[0.02em] text-muted-foreground">
              {{ t('account.resources.media') }}
            </dt>
            <dd v-if="loading && !usage" class="h-8 w-24 rounded bg-muted/50 motion-safe:animate-pulse" />
            <dd v-else-if="usage" class="space-y-1">
              <div class="flex items-baseline gap-1.5 text-[28px] font-semibold leading-none tracking-[-0.025em] text-foreground tabular-nums">
                <SpringNumberRoll :value="mediaKB" />
                <span class="text-xs font-normal text-muted-foreground">KB</span>
              </div>
              <p class="text-xs text-muted-foreground tabular-nums">
                {{ t('account.proPricing.usage.mediaFiles', { files: usage.media.files }) }}
              </p>
            </dd>
            <dd v-else class="text-sm font-medium text-muted-foreground">—</dd>
          </div>

          <!-- AI Conversations -->
          <div class="space-y-1.5 p-6">
            <dt class="text-xs font-medium tracking-[0.02em] text-muted-foreground">
              {{ t('account.resources.history') }}
            </dt>
            <dd v-if="loading && !usage" class="h-8 w-20 rounded bg-muted/50 motion-safe:animate-pulse" />
            <dd v-else-if="usage" class="space-y-1">
              <div class="flex items-baseline gap-1.5 text-[28px] font-semibold leading-none tracking-[-0.025em] text-foreground tabular-nums">
                <SpringNumberRoll :value="usage.ai_history.conversations" />
                <span class="text-xs font-normal text-muted-foreground">
                  {{ t('account.proPricing.usage.conversationsUnit') }}
                </span>
              </div>
              <p class="text-xs text-muted-foreground">
                {{ t('account.resources.aiTitle') }}
              </p>
            </dd>
            <dd v-else class="text-sm font-medium text-muted-foreground">—</dd>
          </div>
        </dl>

        <!-- Personal Data Export Strip -->
        <div class="flex flex-wrap items-center justify-between gap-4 border-t border-border bg-muted/25 px-6 py-4">
          <div class="space-y-0.5">
            <p class="text-sm font-medium text-foreground">
              {{ t('account.proPricing.usage.exportTitle') }}
            </p>
            <p class="text-xs text-muted-foreground">
              {{ t('account.proPricing.usage.exportDesc') }}
            </p>
            <p v-if="downloadFailed" role="alert" class="pt-1 text-xs text-destructive">
              {{ t('account.resources.exportFailed') }}
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <SpringStatefulButton
              :phase="exportPhase.json"
              :idle-label="t('account.proPricing.usage.exportJson')"
              :loading-label="t('account.proPricing.usage.exporting')"
              :done-label="t('account.proPricing.usage.exported')"
              variant="outline"
              :disabled="Boolean(activeDownload) && exportPhase.json === 'idle'"
              @click="download('json')"
            >
              <template #idle-icon>
                <Download class="size-3.5 text-muted-foreground" aria-hidden="true" />
              </template>
            </SpringStatefulButton>

            <SpringStatefulButton
              :phase="exportPhase.markdown"
              :idle-label="t('account.proPricing.usage.exportMd')"
              :loading-label="t('account.proPricing.usage.exporting')"
              :done-label="t('account.proPricing.usage.exported')"
              variant="outline"
              :disabled="Boolean(activeDownload) && exportPhase.markdown === 'idle'"
              @click="download('markdown')"
            >
              <template #idle-icon>
                <Download class="size-3.5 text-muted-foreground" aria-hidden="true" />
              </template>
            </SpringStatefulButton>
          </div>
        </div>
      </template>
    </div>
  </section>
</template>
