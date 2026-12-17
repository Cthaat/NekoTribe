<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  AlertCircle,
  Bell,
  Loader2,
  Moon,
  Plus,
  RefreshCw,
  Trash2
} from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import {
  v2B31DeletePushSubscription,
  v2B31GetNotificationPreferences,
  v2B31ListPushSubscriptions,
  v2B31UpdateNotificationPreferences,
  v2B31UpsertPushSubscription
} from '@/api/v2/b31-client';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  B31_MAX_PUSH_SUBSCRIPTIONS,
  classifyB31Error,
  isInB31QuietHours,
  validateB31PushEndpoint,
  validateB31PushKeys,
  type B31NotificationPreferences,
  type B31PushSubscriptionRecord
} from '@/utils/b31-client';

const { t } = useAppLocale();

const prefs = ref<B31NotificationPreferences | null>(null);
const subscriptions = ref<B31PushSubscriptionRecord[]>([]);
const loading = ref(false);
const saving = ref(false);
const registering = ref(false);
const deletingId = ref<string | null>(null);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

const endpointInput = ref('');
const p256dhInput = ref('');
const authInput = ref('');
const browserSubscribing = ref(false);
const runtimeConfig = useRuntimeConfig();

const browserPushSupported = computed(
  () =>
    import.meta.client &&
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
);

const vapidPublicKey = computed(() =>
  String(runtimeConfig.public.vapidPublicKey ?? '').trim()
);

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

async function handleBrowserSubscribe(): Promise<void> {
  if (!browserPushSupported.value || browserSubscribing.value) return;
  if (!vapidPublicKey.value) {
    toast.error(t('b31.pushPrefs.vapidMissing'));
    return;
  }
  browserSubscribing.value = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      toast.error(t('b31.pushPrefs.permissionDenied'));
      return;
    }
    const registration = await navigator.serviceWorker.register('/sw-push.js');
    await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    const sub =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey.value)
      }));
    const json = sub.toJSON();
    const endpoint = json.endpoint ?? sub.endpoint;
    const p256dh = json.keys?.p256dh ?? '';
    const auth = json.keys?.auth ?? '';
    if (!endpoint || !p256dh || !auth) {
      toast.error(t('b31.pushPrefs.invalidSubscription'));
      return;
    }
    const saved = await v2B31UpsertPushSubscription({
      endpoint,
      keys: { p256dh, auth },
      userAgent: navigator.userAgent
    });
    const idx = subscriptions.value.findIndex(item => item.id === saved.id);
    if (idx >= 0) subscriptions.value[idx] = saved;
    else subscriptions.value = [...subscriptions.value, saved];
    toast.success(t('b31.pushPrefs.registered'));
  } catch {
    toast.error(t('b31.pushPrefs.saveFailed'));
  } finally {
    browserSubscribing.value = false;
  }
}

let controller: AbortController | null = null;

function cancelActive(): void {
  controller?.abort();
  controller = null;
}

onBeforeUnmount(cancelActive);

const isQuietNow = computed(() => {
  if (!prefs.value) return false;
  try {
    return isInB31QuietHours(new Date(), prefs.value);
  } catch {
    return false;
  }
});

const BOOL_CHANNEL_KEYS = [
  'pushEnabled',
  'mentions',
  'replies',
  'likes',
  'follows',
  'directMessages',
  'groupEvents'
] as const;

async function loadAll(): Promise<void> {
  cancelActive();
  const nextController = new AbortController();
  controller = nextController;
  loading.value = true;
  unavailable.value = false;
  errorMessage.value = null;

  try {
    const [loadedPrefs, loadedSubs] = await Promise.all([
      v2B31GetNotificationPreferences({ signal: nextController.signal }),
      v2B31ListPushSubscriptions({ signal: nextController.signal })
    ]);
    if (nextController.signal.aborted) return;
    prefs.value = loadedPrefs;
    subscriptions.value = loadedSubs;
  } catch (err) {
    if (nextController.signal.aborted) return;
    const kind = classifyB31Error(err);
    if (kind === 'unavailable') {
      unavailable.value = true;
      errorMessage.value = t('b31.common.unavailable');
    } else {
      errorMessage.value = t('b31.pushPrefs.loadFailed');
    }
  } finally {
    if (controller === nextController) controller = null;
    loading.value = false;
  }
}

onMounted(() => {
  void loadAll();
});

async function patchPrefs(
  patch: Partial<Omit<B31NotificationPreferences, 'userId' | 'updatedAt'>>
): Promise<void> {
  if (!prefs.value || saving.value) return;
  saving.value = true;
  try {
    prefs.value = await v2B31UpdateNotificationPreferences(patch);
    toast.success(t('b31.pushPrefs.saved'));
  } catch (err) {
    const kind = classifyB31Error(err);
    toast.error(
      kind === 'validation'
        ? t('b31.pushPrefs.validationError')
        : t('b31.pushPrefs.saveFailed')
    );
  } finally {
    saving.value = false;
  }
}

async function saveQuietWindow(): Promise<void> {
  if (!prefs.value) return;
  await patchPrefs({
    quietHoursEnabled: prefs.value.quietHoursEnabled,
    quietStart: prefs.value.quietStart,
    quietEnd: prefs.value.quietEnd,
    timezone: prefs.value.timezone
  });
}

async function handleRegister(): Promise<void> {
  if (registering.value) return;
  try {
    validateB31PushEndpoint(endpointInput.value.trim());
    validateB31PushKeys({
      p256dh: p256dhInput.value.trim(),
      auth: authInput.value.trim()
    });
  } catch {
    toast.error(t('b31.pushPrefs.invalidSubscription'));
    return;
  }

  registering.value = true;
  try {
    const created = await v2B31UpsertPushSubscription({
      endpoint: endpointInput.value.trim(),
      keys: {
        p256dh: p256dhInput.value.trim(),
        auth: authInput.value.trim()
      }
    });
    subscriptions.value = [
      created,
      ...subscriptions.value.filter(item => item.id !== created.id)
    ];
    endpointInput.value = '';
    p256dhInput.value = '';
    authInput.value = '';
    toast.success(t('b31.pushPrefs.registered'));
  } catch (err) {
    const kind = classifyB31Error(err);
    toast.error(
      kind === 'validation'
        ? t('b31.pushPrefs.invalidSubscription')
        : t('b31.pushPrefs.saveFailed')
    );
  } finally {
    registering.value = false;
  }
}

async function handleDeleteSubscription(id: string): Promise<void> {
  if (deletingId.value) return;
  deletingId.value = id;
  try {
    await v2B31DeletePushSubscription(id);
    subscriptions.value = subscriptions.value.filter(item => item.id !== id);
    toast.success(t('b31.pushPrefs.deleted'));
  } catch {
    toast.error(t('b31.pushPrefs.deleteFailed'));
  } finally {
    deletingId.value = null;
  }
}
</script>

<template>
  <LiquidGlassSurface preset="island" class="grid gap-5 rounded-2xl p-5">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <Bell class="h-4 w-4 text-primary" />
        <h3 class="text-sm font-semibold">{{ t('b31.pushPrefs.title') }}</h3>
      </div>
      <Button size="sm" variant="outline" :disabled="loading" @click="loadAll">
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

    <div v-else-if="loading && !prefs" class="flex justify-center py-6">
      <Loader2 class="h-5 w-5 animate-spin text-muted-foreground" />
    </div>

    <template v-else-if="prefs">
      <div class="grid gap-2.5 sm:grid-cols-2">
        <div
          v-for="channelKey in BOOL_CHANNEL_KEYS"
          :key="channelKey"
          class="flex items-center justify-between rounded-xl border border-border/50 bg-card/60 px-3 py-2"
        >
          <Label :for="`b31-pref-${channelKey}`" class="text-xs font-medium">
            {{ t(`b31.pushPrefs.channels.${channelKey}`) }}
          </Label>
          <Switch
            :id="`b31-pref-${channelKey}`"
            :model-value="prefs[channelKey]"
            :disabled="saving"
            @update:model-value="(val: boolean) => patchPrefs({ [channelKey]: val })"
          />
        </div>
      </div>

      <LiquidGlassSurface preset="popover" class="space-y-3 rounded-xl p-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <Moon class="h-4 w-4 text-primary" />
            <Label for="b31-quiet-enabled" class="text-xs font-semibold">
              {{ t('b31.pushPrefs.quietHours') }}
            </Label>
            <span
              v-if="prefs.quietHoursEnabled"
              class="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium"
            >
              {{ isQuietNow ? t('b31.pushPrefs.quietActive') : t('b31.pushPrefs.quietStandby') }}
            </span>
          </div>
          <Switch
            id="b31-quiet-enabled"
            v-model="prefs.quietHoursEnabled"
            :disabled="saving"
          />
        </div>

        <div class="grid gap-2 sm:grid-cols-3">
          <div class="grid gap-1">
            <Label for="b31-quiet-start" class="text-[11px] text-muted-foreground">
              {{ t('b31.pushPrefs.quietStart') }}
            </Label>
            <Input id="b31-quiet-start" v-model="prefs.quietStart" placeholder="22:00" class="h-8 text-xs" />
          </div>
          <div class="grid gap-1">
            <Label for="b31-quiet-end" class="text-[11px] text-muted-foreground">
              {{ t('b31.pushPrefs.quietEnd') }}
            </Label>
            <Input id="b31-quiet-end" v-model="prefs.quietEnd" placeholder="07:00" class="h-8 text-xs" />
          </div>
          <div class="grid gap-1">
            <Label for="b31-quiet-tz" class="text-[11px] text-muted-foreground">
              {{ t('b31.pushPrefs.timezone') }}
            </Label>
            <Input id="b31-quiet-tz" v-model="prefs.timezone" placeholder="Asia/Shanghai" class="h-8 text-xs" />
          </div>
        </div>

        <div class="flex justify-end">
          <Button size="sm" :disabled="saving" @click="saveQuietWindow">
            <Loader2 v-if="saving" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
            {{ t('common.save') }}
          </Button>
        </div>
      </LiquidGlassSurface>

      <div class="space-y-3 border-t border-border/50 pt-3">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
          <span>
            {{ t('b31.pushPrefs.subscriptionsTitle') }} ({{ subscriptions.length }}/{{ B31_MAX_PUSH_SUBSCRIPTIONS }})
          </span>
          <Button
            v-if="browserPushSupported"
            type="button"
            size="sm"
            variant="outline"
            class="h-7 gap-1.5 text-xs shadow-none"
            :disabled="browserSubscribing"
            @click="handleBrowserSubscribe"
          >
            <Loader2 v-if="browserSubscribing" class="size-3 animate-spin" aria-hidden="true" />
            <Bell v-else class="size-3" aria-hidden="true" />
            {{ t('b31.pushPrefs.subscribeBrowser') }}
          </Button>
        </div>

        <div v-if="subscriptions.length === 0" class="text-xs text-muted-foreground">
          {{ t('b31.pushPrefs.emptySubscriptions') }}
        </div>

        <div v-else class="space-y-2">
          <div
            v-for="sub in subscriptions"
            :key="sub.id"
            class="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-card/70 px-3 py-2 text-xs"
          >
            <div class="min-w-0">
              <div class="truncate font-medium">{{ sub.endpoint }}</div>
              <div class="truncate text-[11px] text-muted-foreground">{{ sub.userAgent || sub.id }}</div>
            </div>
            <Button
              size="icon"
              variant="ghost"
              :disabled="deletingId === sub.id"
              :aria-label="t('common.delete')"
              @click="handleDeleteSubscription(sub.id)"
            >
              <Trash2 class="h-3.5 w-3.5 text-destructive" />
            </Button>
          </div>
        </div>

        <form class="grid gap-2 pt-1" @submit.prevent="handleRegister">
          <Input
            v-model="endpointInput"
            class="h-8 text-xs"
            :placeholder="t('b31.pushPrefs.endpointPlaceholder')"
          />
          <div class="grid gap-2 sm:grid-cols-2">
            <Input
              v-model="p256dhInput"
              class="h-8 text-xs"
              :placeholder="t('b31.pushPrefs.p256dhPlaceholder')"
            />
            <Input
              v-model="authInput"
              class="h-8 text-xs"
              :placeholder="t('b31.pushPrefs.authPlaceholder')"
            />
          </div>
          <div class="flex justify-end">
            <Button
              type="submit"
              size="sm"
              variant="outline"
              :disabled="registering || !endpointInput.trim() || !p256dhInput.trim() || !authInput.trim()"
            >
              <Plus class="mr-1.5 h-3.5 w-3.5" />
              {{ t('b31.pushPrefs.registerButton') }}
            </Button>
          </div>
        </form>
      </div>
    </template>
  </LiquidGlassSurface>
</template>
