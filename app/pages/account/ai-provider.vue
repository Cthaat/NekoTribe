<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import {
  AlertCircle,
  BookOpen,
  Bot,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  PenLine,
  PlugZap,
  Server,
  Trash2,
} from 'lucide-vue-next';
import {
  getUserProvider,
  putUserProvider,
  removeUserProvider,
  validProviderKey,
  validProviderModel,
  verifyUserProvider,
  type UserProviderPreset,
  type UserProviderView,
} from '@/api/v2/ai-user-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';

interface QuickPreset {
  id: string;
  label: string;
  preset: UserProviderPreset;
  baseUrl?: string;
  model: string;
}

const QUICK_PRESETS: QuickPreset[] = [
  { id: 'deepseek', label: 'DeepSeek', preset: 'custom', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'siliconflow', label: 'SiliconFlow', preset: 'custom', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  { id: 'openrouter', label: 'OpenRouter', preset: 'custom', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { id: 'gemini', label: 'Gemini OpenAI', preset: 'custom', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.0-flash' },
  { id: 'ollama', label: 'Ollama (Docker)', preset: 'custom', baseUrl: 'http://host.docker.internal:11434/v1', model: 'qwen2.5:7b' },
  { id: 'openai', label: 'OpenAI', preset: 'default', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'custom', label: '自定义端点', preset: 'custom', model: '' },
];

const { t } = useAppLocale();
const localePath = useLocalePath();

const loading = ref(true);
const loadError = ref<string | null>(null);
const actionError = ref<string | null>(null);
const saving = ref(false);
const testing = ref(false);
const removing = ref(false);
const confirmingRemove = ref(false);
const showKey = ref(false);

const view = ref<UserProviderView | null>(null);
const preset = ref<UserProviderPreset>('custom');
const customBaseUrl = ref('https://api.deepseek.com/v1');
const model = ref('deepseek-chat');
const apiKey = ref('');
const enabled = ref(true);

let controller: AbortController | null = null;
function nextSignal() {
  controller?.abort();
  controller = new AbortController();
  return controller.signal;
}
onBeforeUnmount(() => controller?.abort());

function normalizeBaseUrlInput(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function validBaseUrlInput(raw: string): boolean {
  const normalized = normalizeBaseUrlInput(raw);
  if (!/^https?:\/\//.test(normalized) || /[?#\\]/.test(normalized) || normalized.length > 500) {
    return false;
  }
  const authority = normalized.slice(normalized.indexOf('://') + 3).split('/')[0];
  if (!authority || authority.includes('@')) return false;
  try {
    return Boolean(new URL(normalized).hostname);
  } catch {
    return false;
  }
}

function applyView(next: UserProviderView) {
  view.value = next;
  if (next.config) {
    preset.value = next.config.preset;
    if (next.config.preset === 'custom' && next.config.base_url) {
      customBaseUrl.value = next.config.base_url;
    }
    model.value = next.config.model;
    enabled.value = next.config.enabled;
  } else if (next.presets.some((item) => item.id === 'provided')) {
    preset.value = 'provided';
    model.value = model.value.trim() || 'gpt-4o-mini';
    enabled.value = true;
  }
  apiKey.value = '';
  confirmingRemove.value = false;
}

function applyQuickPreset(item: QuickPreset) {
  actionError.value = null;
  preset.value = item.preset;
  if (item.baseUrl) customBaseUrl.value = item.baseUrl;
  if (item.model) model.value = item.model;
}

function isQuickPresetSelected(item: QuickPreset): boolean {
  if (preset.value !== item.preset) return false;
  if (item.preset !== 'custom') return true;
  if (item.baseUrl) return normalizedCustomBaseUrl.value === item.baseUrl;
  return !QUICK_PRESETS.some((p) => p.baseUrl && p.baseUrl === normalizedCustomBaseUrl.value);
}

function statusBadgeInfo() {
  const cfg = view.value?.config;
  if (!cfg) return { variant: 'outline' as const, label: t('aiUserProvider.status.unconfigured') };
  if (cfg.reconnect_required) return { variant: 'destructive' as const, label: t('aiUserProvider.status.reconnect') };
  if (cfg.enabled) return { variant: 'default' as const, label: t('aiUserProvider.status.active') };
  return { variant: 'secondary' as const, label: t('aiUserProvider.status.disabled') };
}

function isAbort(error: unknown) {
  return error instanceof Error && error.name === 'AbortError';
}

function errorDetail(error: unknown): string {
  const record = error as { data?: { message?: string }; statusMessage?: string; message?: string } | null;
  const serverMsg = record?.data?.message || (error instanceof Error ? error.message : '');
  const trimmed = typeof serverMsg === 'string' ? serverMsg.trim() : '';
  if (!trimmed || trimmed === 'Service temporarily unavailable') return t('aiUserProvider.failed');
  return trimmed;
}

function errorStatus(error: unknown): number | undefined {
  return (error as { statusCode?: number; status?: number } | null)?.statusCode
    ?? (error as { statusCode?: number; status?: number } | null)?.status;
}

const normalizedCustomBaseUrl = computed(() => normalizeBaseUrlInput(customBaseUrl.value));
const needsKey = computed(() => {
  const cfg = view.value?.config;
  if (!cfg || cfg.reconnect_required) return true;
  if (cfg.preset !== preset.value) return true;
  if (preset.value === 'custom' && cfg.base_url !== normalizedCustomBaseUrl.value) return true;
  return false;
});
const trimmedModel = computed(() => model.value.trim());
const trimmedKey = computed(() => apiKey.value.trim());
const keyReady = computed(() => (trimmedKey.value ? validProviderKey(trimmedKey.value) : !needsKey.value));
const endpointReady = computed(() =>
  preset.value === 'custom'
    ? validBaseUrlInput(customBaseUrl.value)
    : Boolean(view.value?.presets.some((item) => item.id === preset.value))
);
const canSave = computed(() =>
  Boolean(view.value?.setup_available) &&
  endpointReady.value &&
  validProviderModel(trimmedModel.value) &&
  keyReady.value &&
  !saving.value &&
  !testing.value &&
  !removing.value
);

const isDirty = computed(() => {
  const cfg = view.value?.config;
  if (!cfg) return true;
  if (trimmedKey.value.length > 0) return true;
  if (cfg.preset !== preset.value) return true;
  if (preset.value === 'custom' && cfg.base_url !== normalizedCustomBaseUrl.value) return true;
  if (cfg.model !== trimmedModel.value) return true;
  if (cfg.enabled !== enabled.value) return true;
  return false;
});

async function load() {
  loading.value = true;
  loadError.value = null;
  actionError.value = null;
  try {
    applyView(await getUserProvider(nextSignal()));
  } catch (error) {
    if (!isAbort(error)) loadError.value = t('aiUserProvider.failed');
  } finally {
    loading.value = false;
  }
}

async function saveCurrent(showToast = true): Promise<boolean> {
  if (!view.value?.setup_available) return false;
  if (!endpointReady.value) {
    actionError.value = t('aiUserProvider.invalidBaseUrl');
    return false;
  }
  if (!validProviderModel(trimmedModel.value)) {
    actionError.value = t('aiUserProvider.failed');
    return false;
  }
  if (!keyReady.value) {
    actionError.value = t('aiUserProvider.keyRequired');
    return false;
  }
  saving.value = true;
  actionError.value = null;
  try {
    const saved = await putUserProvider(
      {
        preset: preset.value,
        ...(preset.value === 'custom' ? { base_url: normalizedCustomBaseUrl.value } : {}),
        model: trimmedModel.value,
        enabled: enabled.value,
        ...(trimmedKey.value ? { api_key: trimmedKey.value } : {}),
      },
      nextSignal()
    );
    applyView(saved);
    if (showToast) toast.success(t('aiUserProvider.saved'));
    return true;
  } catch (error) {
    if (!isAbort(error)) {
      const msg = errorStatus(error) === 409 ? t('aiUserProvider.changed') : errorDetail(error);
      actionError.value = msg;
      toast.error(msg);
    }
    return false;
  } finally {
    saving.value = false;
  }
}

async function testSaved() {
  actionError.value = null;
  if (isDirty.value) {
    const savedOk = await saveCurrent(false);
    if (!savedOk) return;
  }
  if (!view.value?.config || testing.value) return;
  testing.value = true;
  try {
    await verifyUserProvider(nextSignal());
    toast.success(t('aiUserProvider.verified'));
  } catch (error) {
    if (!isAbort(error)) {
      const msg = errorStatus(error) === 409 ? t('aiUserProvider.changed') : errorDetail(error);
      actionError.value = msg;
      toast.error(msg);
    }
  } finally {
    testing.value = false;
  }
}

async function confirmRemove() {
  if (removing.value) return;
  removing.value = true;
  actionError.value = null;
  try {
    await removeUserProvider(nextSignal());
    if (view.value) applyView({ ...view.value, config: null });
    toast.success(t('aiUserProvider.removed'));
  } catch (error) {
    if (!isAbort(error)) toast.error(errorDetail(error));
  } finally {
    removing.value = false;
  }
}

watch(preset, () => {
  actionError.value = null;
});

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="w-full space-y-5">
    <Card>
      <CardHeader class="border-b">
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0 space-y-1">
            <CardTitle class="flex items-center gap-2 text-lg">
              <Bot class="size-5 text-primary" />
              {{ t('aiUserProvider.title') }}
            </CardTitle>
            <CardDescription>{{ t('aiUserProvider.description') }}</CardDescription>
          </div>
          <Badge v-if="view?.setup_available" :variant="statusBadgeInfo().variant" class="shrink-0">
            <CheckCircle2 v-if="view?.config?.enabled && !view?.config?.reconnect_required" class="size-3.5" />
            {{ statusBadgeInfo().label }}
          </Badge>
        </div>
      </CardHeader>

      <CardContent class="pt-6">
        <div v-if="loading" class="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 class="size-4 animate-spin" />
          <span>{{ t('aiUserProvider.loading') }}</span>
        </div>

        <div v-else-if="loadError" class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive" role="alert">
          <span>{{ loadError }}</span>
          <Button type="button" size="sm" variant="outline" @click="load">
            {{ t('aiUserProvider.retry') }}
          </Button>
        </div>

        <div v-else-if="!view?.setup_available" class="flex items-start gap-2.5 rounded-lg border bg-muted/50 p-4 text-sm text-muted-foreground" role="status">
          <Server class="mt-0.5 size-4 shrink-0" />
          <span>{{ t('aiUserProvider.unavailable') }}</span>
        </div>

        <form v-else class="space-y-5" method="post" @submit.prevent="saveCurrent(true)">
          <div
            v-if="view.config?.reconnect_required"
            class="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5 text-sm text-amber-800 dark:text-amber-300"
            role="status"
          >
            <AlertCircle class="mt-0.5 size-4 shrink-0" />
            <span>{{ t('aiUserProvider.changed') }}</span>
          </div>

          <!-- Quick presets -->
          <div class="space-y-2">
            <Label class="text-xs text-muted-foreground">{{ t('aiUserProvider.quickPresets') }}</Label>
            <div class="flex flex-wrap gap-1.5">
              <Button
                v-for="item in QUICK_PRESETS"
                :key="item.id"
                type="button"
                size="sm"
                :variant="isQuickPresetSelected(item) ? 'secondary' : 'outline'"
                :class="isQuickPresetSelected(item) ? 'border border-foreground/20 font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'"
                @click="applyQuickPreset(item)"
              >
                {{ item.label }}
              </Button>
            </div>
          </div>

          <!-- Endpoint Type Selector -->
          <div class="space-y-2">
            <Label class="text-sm font-medium">{{ t('aiUserProvider.endpoint') }}</Label>
            <div class="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                class="flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-left text-sm font-medium transition-colors"
                :class="preset === 'custom'
                  ? 'border-foreground/35 bg-accent/60 text-foreground shadow-xs'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent/30 hover:text-foreground'"
                @click="preset = 'custom'"
              >
                <PlugZap class="size-4 shrink-0" />
                <span>{{ t('aiUserProvider.preset.custom') }}</span>
              </button>
              <button
                v-for="item in view.presets"
                :key="item.id"
                type="button"
                class="flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-left text-sm font-medium transition-colors"
                :class="preset === item.id
                  ? 'border-foreground/35 bg-accent/60 text-foreground shadow-xs'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent/30 hover:text-foreground'"
                @click="preset = item.id"
              >
                <Server class="size-4 shrink-0" />
                <span>{{ t(`aiUserProvider.preset.${item.id}`) }}</span>
              </button>
            </div>
            <p v-if="preset !== 'custom'" class="text-xs text-muted-foreground">
              {{ view.presets.find((item) => item.id === preset)?.base_url }}
            </p>
          </div>

          <!-- Custom Base URL -->
          <div v-if="preset === 'custom'" class="space-y-2">
            <Label for="ai-provider-base-url">{{ t('aiUserProvider.customBaseUrl') }}</Label>
            <Input
              id="ai-provider-base-url"
              v-model="customBaseUrl"
              type="url"
              autocomplete="off"
              spellcheck="false"
              class="font-mono text-xs sm:text-sm"
              :placeholder="t('aiUserProvider.customBaseUrlPlaceholder')"
            />
            <p class="text-xs text-muted-foreground">
              {{ t('aiUserProvider.customBaseUrlHint') }}
            </p>
          </div>

          <!-- Model & API Key -->
          <div class="grid gap-4 sm:grid-cols-2">
            <div class="space-y-2">
              <Label for="ai-provider-model">{{ t('aiUserProvider.model') }}</Label>
              <Input
                id="ai-provider-model"
                v-model="model"
                autocomplete="off"
                spellcheck="false"
                class="font-mono text-xs sm:text-sm"
                placeholder="deepseek-chat / gpt-4o-mini"
              />
            </div>

            <div class="space-y-2">
              <Label for="ai-provider-key">{{ t('aiUserProvider.key') }}</Label>
              <div class="relative">
                <Input
                  id="ai-provider-key"
                  v-model="apiKey"
                  :type="showKey ? 'text' : 'password'"
                  autocomplete="off"
                  spellcheck="false"
                  class="pr-9 font-mono text-xs sm:text-sm"
                  :placeholder="needsKey ? 'sk-...' : t('aiUserProvider.keepKey')"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="absolute top-1/2 right-1 h-7 w-7 -translate-y-1/2"
                  :aria-label="showKey ? 'Hide API key' : 'Show API key'"
                  @click="showKey = !showKey"
                >
                  <EyeOff v-if="showKey" class="size-4" />
                  <Eye v-else class="size-4" />
                </Button>
              </div>
              <p v-if="needsKey && !trimmedKey" class="text-xs text-muted-foreground">
                {{ t('aiUserProvider.keyRequired') }}
              </p>
            </div>
          </div>

          <!-- Enable Toggle -->
          <div class="flex items-center justify-between gap-4 rounded-lg border bg-muted/30 px-4 py-3">
            <Label for="ai-provider-enabled" class="cursor-pointer text-sm font-medium">
              {{ t('aiUserProvider.enable') }}
            </Label>
            <Switch id="ai-provider-enabled" v-model="enabled" />
          </div>

          <!-- Diagnostic Error Alert -->
          <div
            v-if="actionError"
            class="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/5 p-3.5 text-sm text-destructive"
            role="alert"
          >
            <AlertCircle class="mt-0.5 size-4 shrink-0" />
            <span>{{ actionError }}</span>
          </div>

          <!-- Action Row -->
          <div class="flex flex-wrap items-center gap-2 border-t pt-4">
            <Button type="submit" :disabled="!canSave">
              <Loader2 v-if="saving" class="size-4 animate-spin" />
              {{ t('aiUserProvider.save') }}
            </Button>

            <Button
              type="button"
              variant="outline"
              :disabled="saving || testing || removing || (!view.config && !canSave)"
              @click="testSaved"
            >
              <Loader2 v-if="testing" class="size-4 animate-spin" />
              <PlugZap v-else class="size-4" />
              {{ testing ? t('aiUserProvider.testing') : t('aiUserProvider.test') }}
            </Button>

            <template v-if="view.config && !confirmingRemove">
              <Button
                type="button"
                variant="outline"
                class="ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
                :disabled="removing"
                @click="confirmingRemove = true"
              >
                <Trash2 class="size-4" />
                {{ t('aiUserProvider.remove') }}
              </Button>
            </template>

            <div v-else-if="confirmingRemove" class="ml-auto flex flex-wrap items-center gap-2">
              <span class="text-xs text-muted-foreground">{{ t('aiUserProvider.removePrompt') }}</span>
              <Button type="button" size="sm" variant="destructive" :disabled="removing" @click="confirmRemove">
                {{ t('aiUserProvider.remove') }}
              </Button>
              <Button type="button" size="sm" variant="outline" :disabled="removing" @click="confirmingRemove = false">
                {{ t('aiUserProvider.cancel') }}
              </Button>
            </div>
          </div>

          <!-- Quick Links to AI Workspaces -->
          <div class="flex flex-wrap items-center gap-2 pt-1">
            <Button variant="outline" size="sm" as-child>
              <NuxtLink :to="localePath('/ai/writing')">
                <PenLine class="size-3.5" />
                {{ t('aiUserProvider.goWriting') }}
              </NuxtLink>
            </Button>
            <Button variant="outline" size="sm" as-child>
              <NuxtLink :to="localePath('/ai/knowledge')">
                <BookOpen class="size-3.5" />
                {{ t('aiUserProvider.goKnowledge') }}
              </NuxtLink>
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  </div>
</template>
