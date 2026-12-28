import type { NuxtApp } from '#app';
import { usePreferenceStore } from '~/stores/user';

/** Keep refresh and any subsequent cleanup bound to the original request's store. */
export function refreshForRetry(
  app: NuxtApp,
  assertActiveRequest: () => void
): Promise<() => void> {
  return app.runWithContext(async () => {
    assertActiveRequest();
    const store = usePreferenceStore();
    await store.refreshAccessToken();
    return () => store.clearAuthState();
  });
}
