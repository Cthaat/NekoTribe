/**
 * 全局未读汇总视图状态（app/composables/useUnreadSummaryView.ts）
 * 职责：通过 Nuxt `useState` 共享通知与私信未读计数快照及过期标记（`stale`），
 * 供侧边栏、移动端底栏徽标与 `services/unread-summary` 协同读写。
 */
import type { UnreadView } from '@/services/unread-summary';

/** 返回跨组件共享的未读统计视图响应式状态 */
export function useUnreadSummaryView() {
  return useState<UnreadView>('unread-summary-view', () => ({ summary: null, stale: false }));
}
