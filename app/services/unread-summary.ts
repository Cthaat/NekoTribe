import { z } from 'zod';

const count = z.number().int().nonnegative().safe();
const counters = {
  notifications_unread: count,
  dm_unread: count,
  channel_unread: count,
  mentions_unread: count,
  group_invites_pending: count,
  moderation_pending: count
};
export const unreadFields = Object.keys(counters) as (keyof typeof counters)[];
export const unreadEnvelope = z.object({
  code: z.literal(200),
  message: z.string(),
  data: z.object({ ...counters, updated_at: z.string().datetime({ precision: 3 }) }).strict(),
  meta: z.null()
}).strict();
export type UnreadSummary = z.infer<typeof unreadEnvelope>['data'];
export interface UnreadView { summary: UnreadSummary | null; stale: boolean }

// One controller per signed-in account, backend and connection generation.
export function createUnreadReader(
  read: (signal: AbortSignal) => Promise<UnreadSummary>,
  publish: (view: UnreadView) => void,
  foreground: () => boolean
) {
  let active: AbortController | undefined;
  let followUp = false;
  let retriedExpiredSample = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(timer);
    active?.abort();
    active = undefined;
    followUp = false;
  }

  function schedule(delay = 5000) {
    if (!disposed && foreground()) timer = setTimeout(refresh, delay);
  }

  async function refresh() {
    if (disposed || !foreground()) return;
    cancel();
    const request = new AbortController();
    active = request;
    // Bound both transport and reconciliation, even during an auth refresh
    // or when the transport is slow to acknowledge cancellation.
    const deadline = setTimeout(() => request.abort(), 15000);
    const aborted = new Promise<never>((_, reject) => {
      request.signal.onabort = () => reject(request.signal.reason);
    });
    let delay = 5000;
    try {
      const summary = await Promise.race([aborted, read(request.signal)]);
      if (request !== active) return;
      if (!followUp) publish({ summary, stale: false });
      const age = Date.now() - Date.parse(summary.updated_at);
      if (age >= 5000) {
        // Reconcile immediately once. Repeated expired samples (including a
        // device clock ahead of the server) must not create a hot loop.
        delay = retriedExpiredSample ? 1000 : 0;
        retriedExpiredSample = true;
      } else {
        retriedExpiredSample = false;
        if (age >= 0) delay -= age;
      }
    } catch {
      if (request === active && (!followUp || request.signal.aborted)) {
        publish({ summary: null, stale: true });
      }
    } finally {
      clearTimeout(deadline);
      request.signal.onabort = null;
      if (request === active) {
        active = undefined;
        if (followUp) void refresh();
        else schedule(delay);
      }
    }
  }

  function hint() {
    if (disposed) return;
    // The hint has no category. It may reflect lost visibility in any field.
    publish({ summary: null, stale: false });
    if (active) followUp = true;
    else void refresh();
  }

  function invalidate() {
    if (disposed) return;
    cancel();
    publish({ summary: null, stale: false });
    void refresh();
  }

  function dispose() {
    disposed = true;
    cancel();
    publish({ summary: null, stale: false });
  }
  return { refresh, schedule, hint, invalidate, dispose };
}
