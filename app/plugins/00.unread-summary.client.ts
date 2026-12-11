import { reactive, watch } from 'vue';
import { apiFetch } from '@/composables/useApi';
import { useRealtimeSocket } from '@/composables/useRealtimeSocket';
import { useUnreadSummaryView } from '@/composables/useUnreadSummaryView';
import { authQueueFor } from '@/services/auth-request-queue';
import { unreadAccessObservers } from '@/services/unread-access';
import { createUnreadReader, unreadEnvelope } from '@/services/unread-summary';
import { usePreferenceStore } from '@/stores/user';
import { resolveApiBaseUrl, resolveRealtimeUrl } from '@/utils/apiBase';

export default defineNuxtPlugin(app => {
  if (String(app.$config.public.unreadSummaryEnabled) !== 'true') return;
  // Nuxt hydrates public runtime config as plain data. Observe in-app backend changes
  // before the shared realtime client binds its owner to these endpoints.
  app.$config.public = reactive(app.$config.public);
  const preferences = usePreferenceStore();
  const auth = authQueueFor(app);
  const realtime = useRealtimeSocket();
  const view = useUnreadSummaryView();
  const visible = () => document.visibilityState === 'visible';
  let reader: ReturnType<typeof createUnreadReader> | undefined;
  let generation = 0;

  function reset(reconcile = true) {
    reader?.dispose();
    reader = undefined;
    const current = ++generation;
    // Account and socket observers can fire several times in one store update.
    // Clear synchronously on each transition; issue only its final owner's GET.
    queueMicrotask(() => {
      if (generation !== current || !preferences.isLoggedIn || auth.isIdentityChanging) return;
      reader = createUnreadReader(async signal => {
        const response = await app.runWithContext(() => apiFetch<unknown>('/api/v2/sync/unread-summary', {
          method: 'GET', cache: 'no-store', signal
        }));
        return unreadEnvelope.parse(response).data;
      }, value => { view.value = value; }, visible);
      if (reconcile) void reader.refresh();
      else reader.schedule();
    });
  }

  function resetOwner() {
    unreadAccessObservers.delete(app);
    if (preferences.isLoggedIn && !auth.isIdentityChanging) {
      // Business HTTP receipts belong to the account and API backend. A new
      // socket replaces the reader, while these receipts target its successor.
      unreadAccessObservers.set(app, () => {
        if (reader) reader.invalidate();
        else reset();
      });
    }
    reset();
  }

  const unsubscribe = realtime.subscribe(message => {
    if (message.type === 'unread_summary_invalidated') reader?.hint();
  });
  const stopAuth = auth.subscribe(resetOwner);
  const stopOwner = watch([
    () => preferences.preferences.user.id,
    () => resolveApiBaseUrl(app.$config.public)
  ], resetOwner, { flush: 'sync' });
  const stopSocketOwner = watch([
    () => resolveRealtimeUrl({ config: app.$config.public }),
    realtime.ownerRevision
  ], () => reset(), { flush: 'sync' });
  const stopConnection = watch(realtime.connectionRevision, () => reset(false), { flush: 'sync' });
  const stopRecovery = watch(realtime.recoveryRevision, () => { void reader?.refresh(); }, { flush: 'sync' });
  function foregroundChanged() {
    if (visible()) void reader?.refresh();
  }
  document.addEventListener('visibilitychange', foregroundChanged);
  resetOwner();
  app.vueApp.onUnmount(() => {
    ++generation;
    stopAuth();
    stopOwner();
    stopSocketOwner();
    stopConnection();
    stopRecovery();
    unsubscribe();
    reader?.dispose();
    unreadAccessObservers.delete(app);
    document.removeEventListener('visibilitychange', foregroundChanged);
  });
  return { provide: { refreshUnreadSummary: () => reader?.refresh() } };
});
