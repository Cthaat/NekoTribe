<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  AlertCircle,
  Bell,
  Loader2,
  Moon,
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
  type B31NotificationPreferences,
  type B31PushSubscriptionRecord
} from '@/utils/b31-client';

import { authQueueFor } from '@/services/auth-request-queue';
import {
  browserEndpointHash,
  browserKeyMatches,
  matchesBrowserEndpoint,
  ensurePushWorker,
  confirmsPushDeletion,
  detachBrowserSubscription,
  pushHost,
  readBrowserSubscription,
  saveBrowserSubscription,
  watchPushSession
} from '@/services/b31-browser-push';

import { checkBrowserReceipt } from '@/services/b31-push-check';

const { t } = useAppLocale();
const queue = authQueueFor(useNuxtApp());
const ownerRevision = queue.revision;
const scope = new AbortController();
const { signal } = scope;
let stopWatching: (() => void) | undefined;
const expired = ref(false);

const prefs = ref<B31NotificationPreferences | null>(null);
const quietDraft = ref({ quietHoursEnabled: false, quietStart: '', quietEnd: '', timezone: '' });
const subscriptions = ref<B31PushSubscriptionRecord[]>([]);
const loading = ref(false);
const saving = ref(false);
const deletingId = ref<string | null>(null);
const unavailable = ref(false);
const errorMessage = ref<string | null>(null);

const localEndpoint = ref('');
const localHash = ref('');
const inspectionFailed = ref(false);
const removingLocal = ref(false);
const unlinked = computed(() => !!localEndpoint.value &&
  !subscriptions.value.some(item => matchesBrowserEndpoint(item, localEndpoint.value, localHash.value)));
const browserSubscribing = ref(false);
const checking = ref(false);
const busy = computed(() => checking.value || loading.value || saving.value || browserSubscribing.value ||
  removingLocal.value || deletingId.value !== null);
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

const keyChanged = ref(false);
const currentRecord = computed(() => subscriptions.value.find(row =>
  matchesBrowserEndpoint(row, localEndpoint.value, localHash.value)));
const checkEnabled = computed(() => String(runtimeConfig.public.browserPushCheck) === '1');
const ticket = ref('');
const receipt = ref('');
let checkScope: AbortController | undefined;
let checkTimer: ReturnType<typeof setTimeout> | undefined;

function clearCheck(): void {
  checkScope?.abort();
  checkScope = undefined;
  clearTimeout(checkTimer);
  ticket.value = '';
  receipt.value = '';
  checking.value = false;
}

async function startCheck(): Promise<void> {
  const record = currentRecord.value;
  if (!record || signal.aborted || busy.value || !checkEnabled.value || !prefs.value?.pushEnabled ||
      prefs.value.userId !== record.userId || isQuietNow.value || keyChanged.value || inspectionFailed.value) return;
  clearCheck();
  const session = new AbortController();
  checkScope = session;
  checking.value = true;
  try {
    if (Notification.permission !== 'granted') throw new Error('B31_CHECK_PERMISSION');
    const code = await checkBrowserReceipt(
      record, urlBase64ToUint8Array(vapidPublicKey.value), session.signal,
      value => {
        ticket.value = value;
        const expires = Number(value.split('.')[5]) * 1000;
        checkTimer = setTimeout(clearCheck, Math.max(0, expires - Date.now()));
      },
      () => v2B31ListPushSubscriptions({ signal: session.signal })
    );
    if (session.signal.aborted) return;
    ticket.value = '';
    receipt.value = code;
  } catch {
    if (session.signal.aborted) return;
    clearCheck();
    toast.error(t('b31.pushPrefs.checkFailed'));
  }
}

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

async function inspectDevice(): Promise<void> {
  if (signal.aborted || !browserPushSupported.value) return;
  try {
    const current = await readBrowserSubscription();
    const hash = current ? await browserEndpointHash(current.endpoint) : '';
    if (signal.aborted) return;
    localHash.value = hash;
    localEndpoint.value = current?.endpoint ?? '';
    keyChanged.value = !!current && !!vapidPublicKey.value &&
      !browserKeyMatches(current, urlBase64ToUint8Array(vapidPublicKey.value));
    inspectionFailed.value = false;
  } catch {
    if (!signal.aborted) inspectionFailed.value = true;
  }
}

async function handleBrowserSubscribe(): Promise<void> {
  if (!browserPushSupported.value || busy.value || signal.aborted || !prefs.value || unlinked.value) return;
  if (!vapidPublicKey.value) {
    toast.error(t('b31.pushPrefs.vapidMissing'));
    return;
  }
  const owner = prefs.value.userId;
  browserSubscribing.value = true;
  try {
    const permission = await Notification.requestPermission();
    signal.throwIfAborted();
    if (permission !== 'granted') {
      toast.error(t('b31.pushPrefs.permissionDenied'));
      return;
    }
    const registration = await ensurePushWorker(navigator.serviceWorker, signal);
    signal.throwIfAborted();
    const saved = await saveBrowserSubscription(
      registration.pushManager, urlBase64ToUint8Array(vapidPublicKey.value),
      owner, subscriptions.value, signal,
      input => v2B31UpsertPushSubscription({ ...input, userAgent: navigator.userAgent }, { signal })
    );
    if (signal.aborted) return;
    subscriptions.value = [saved, ...subscriptions.value.filter(item => item.id !== saved.id)];
    toast.success(t('b31.pushPrefs.registered'));
  } catch {
    if (!signal.aborted) toast.error(t('b31.pushPrefs.saveFailed'));
  } finally {
    await inspectDevice();
    browserSubscribing.value = false;
  }
}

let controller: AbortController | null = null;

function cancelActive(): void {
  controller?.abort();
  controller = null;
}

const now = ref(new Date());
let clock: ReturnType<typeof setInterval> | undefined;
onBeforeUnmount(() => {
  clearCheck();
  stopWatching?.();
  scope.abort();
  cancelActive();
  clearInterval(clock);
});

const isQuietNow = computed(() => {
  if (!prefs.value) return false;
  try {
    return isInB31QuietHours(now.value, prefs.value);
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
  if (busy.value || signal.aborted) return;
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
    if (signal.aborted || nextController.signal.aborted) return;
    if (loadedPrefs.userId <= 0 || loadedSubs.some(item => item.userId !== loadedPrefs.userId)) throw new Error('B31_SUBSCRIPTION_MISMATCH');
    prefs.value = loadedPrefs;
    const { quietHoursEnabled, quietStart, quietEnd, timezone } = loadedPrefs;
    quietDraft.value = { quietHoursEnabled, quietStart, quietEnd, timezone };
    subscriptions.value = loadedSubs;
    await inspectDevice();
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
  stopWatching = watchPushSession(queue, ownerRevision, () => {
    clearCheck();
    expired.value = true;
    scope.abort();
    cancelActive();
    clearInterval(clock);
    prefs.value = null;
    subscriptions.value = [];
    localEndpoint.value = '';
    localHash.value = '';
  });
  if (signal.aborted) return;
  clock = setInterval(() => { now.value = new Date(); }, 30000);
  void loadAll();
});

async function patchPrefs(
  patch: Partial<Omit<B31NotificationPreferences, 'userId' | 'updatedAt'>>
): Promise<void> {
  if (!prefs.value || busy.value || signal.aborted) return;
  saving.value = true;
  try {
    const saved = await v2B31UpdateNotificationPreferences(patch, { signal });
    if (signal.aborted) return;
    if (saved.userId !== prefs.value.userId) throw new Error('B31_PREFERENCE_MISMATCH');
    prefs.value = saved;
    toast.success(t('b31.pushPrefs.saved'));
  } catch (err) {
    if (signal.aborted) return;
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
  await patchPrefs({ ...quietDraft.value });
}

async function disconnectLocal(endpoint: string): Promise<void> {
  if (!endpoint || signal.aborted || !browserPushSupported.value) return;
  removingLocal.value = true;
  try {
    if (!await detachBrowserSubscription(endpoint)) throw new Error('B31_LOCAL_STILL_ACTIVE');
  } catch {
    if (!signal.aborted) toast.error(t('b31.pushPrefs.localFailed'));
  } finally {
    await inspectDevice();
    removingLocal.value = false;
  }
}

async function handleDeleteSubscription(item: B31PushSubscriptionRecord): Promise<void> {
  if (busy.value || signal.aborted || item.userId !== prefs.value?.userId) return;
  deletingId.value = item.id;
  try {
    const receipt = await v2B31DeletePushSubscription(item.id, { signal });
    if (signal.aborted) return;
    if (!confirmsPushDeletion(receipt, item.id)) throw new Error('B31_DELETE_MISMATCH');
    subscriptions.value = subscriptions.value.filter(row => row.id !== item.id);
    toast.success(t('b31.pushPrefs.deleted'));
    if (matchesBrowserEndpoint(item, localEndpoint.value, localHash.value)) await disconnectLocal(localEndpoint.value);
  } catch {
    if (!signal.aborted) toast.error(t('b31.pushPrefs.deleteFailed'));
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
      <Button v-if="!expired" size="sm" variant="outline" :disabled="busy" @click="loadAll">
        <RefreshCw class="mr-1.5 h-3.5 w-3.5" />
        {{ t('b31.common.refresh') }}
      </Button>
    </div>

    <p v-if="expired" role="status" class="text-sm">{{ t('account.settings.sessionChanged') }}</p>
    <div
      v-else-if="errorMessage"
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
      <p class="text-xs text-muted-foreground">{{ t('b31.pushPrefs.alertScope') }}</p>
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
            :disabled="busy"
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
            v-model="quietDraft.quietHoursEnabled"
            :disabled="busy"
          />
        </div>

        <div class="grid gap-2 sm:grid-cols-3">
          <div class="grid gap-1">
            <Label for="b31-quiet-start" class="text-[11px] text-muted-foreground">
              {{ t('b31.pushPrefs.quietStart') }}
            </Label>
            <Input id="b31-quiet-start" :disabled="busy" v-model="quietDraft.quietStart" placeholder="22:00" class="h-8 text-xs" />
          </div>
          <div class="grid gap-1">
            <Label for="b31-quiet-end" class="text-[11px] text-muted-foreground">
              {{ t('b31.pushPrefs.quietEnd') }}
            </Label>
            <Input id="b31-quiet-end" :disabled="busy" v-model="quietDraft.quietEnd" placeholder="07:00" class="h-8 text-xs" />
          </div>
          <div class="grid gap-1">
            <Label for="b31-quiet-tz" class="text-[11px] text-muted-foreground">
              {{ t('b31.pushPrefs.timezone') }}
            </Label>
            <Input id="b31-quiet-tz" v-model="quietDraft.timezone" :disabled="busy" placeholder="Asia/Shanghai" class="h-8 text-xs" />
          </div>
        </div>

        <div class="flex justify-end">
          <Button size="sm" :disabled="busy" @click="saveQuietWindow">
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
            :disabled="busy || unlinked || inspectionFailed || keyChanged || !vapidPublicKey"
            @click="handleBrowserSubscribe"
          >
            <Loader2 v-if="browserSubscribing" class="size-3 animate-spin" aria-hidden="true" />
            <Bell v-else class="size-3" aria-hidden="true" />
            {{ t('b31.pushPrefs.subscribeBrowser') }}
          </Button>
        </div>

        <p class="text-xs text-muted-foreground">{{ t('b31.pushPrefs.scopeNotice') }}</p>
        <p v-if="!browserPushSupported" role="status" class="text-xs">{{ t('b31.pushPrefs.unsupported') }}</p>
        <p v-else-if="inspectionFailed" role="alert" class="text-xs">{{ t('b31.pushPrefs.inspectFailed') }}</p>
        <p v-else-if="!vapidPublicKey" role="status" class="text-xs">{{ t('b31.pushPrefs.vapidMissing') }}</p>
        <div v-if="!inspectionFailed && (unlinked || keyChanged)" class="space-y-2 rounded-lg border p-3 text-xs">
          <p>{{ unlinked ? t('b31.pushPrefs.unlinked') : t('b31.pushPrefs.keyChanged') }}</p>
          <Button size="sm" variant="outline" :disabled="busy" @click="disconnectLocal(localEndpoint)">
            {{ t('b31.pushPrefs.disconnectLocal') }}
          </Button>
        </div>
        <div
          v-if="checkEnabled && currentRecord && !inspectionFailed && !keyChanged && vapidPublicKey"
          class="space-y-2 rounded-lg border p-3 text-xs"
        >
          <p>{{ t('b31.pushPrefs.checkHint') }}</p>
          <Button
            v-if="!checking"
            size="sm"
            variant="outline"
            :disabled="busy || !prefs.pushEnabled || isQuietNow"
            @click="startCheck"
          >
            {{ t('b31.pushPrefs.checkStart') }}
          </Button>
          <template v-else>
            <p role="status">{{ receipt ? t('b31.pushPrefs.receipt') : t('b31.pushPrefs.ticket') }}</p>
            <code class="block select-all break-all" translate="no">{{ receipt || ticket }}</code>
            <Button size="sm" variant="outline" @click="clearCheck">{{ t('b31.pushPrefs.checkEnd') }}</Button>
          </template>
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
              <div class="truncate font-medium">{{ sub.platform === 'web_push' ? pushHost(sub.endpoint) : sub.platform.toUpperCase() }}
                <span v-if="currentRecord?.id === sub.id"> · {{ t('b31.pushPrefs.thisBrowser') }}</span></div>
              <div class="truncate text-[11px] text-muted-foreground">{{ sub.userAgent || sub.createdAt }}</div>
            </div>
            <Button
              size="icon"
              variant="ghost"
              :disabled="busy"
              :aria-label="t('common.delete')"
              @click="handleDeleteSubscription(sub)"
            >
              <Trash2 class="h-3.5 w-3.5 text-destructive" />
            </Button>
          </div>
        </div>

      </div>
    </template>
  </LiquidGlassSurface>
</template>
