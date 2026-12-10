import type { UnreadView } from '@/services/unread-summary';

export function useUnreadSummaryView() {
  return useState<UnreadView>('unread-summary-view', () => ({ summary: null, stale: false }));
}
