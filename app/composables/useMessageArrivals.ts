/**
 * 新到达聊天消息增量识别器（app/composables/useMessageArrivals.ts）
 * 职责：对比消息 ID 列表更新前后的尾部锚点，仅将追加在原末尾之后的新消息标记为 `arrived`，
 * 用于控制仅对实时新消息播放气泡入场动效，而不对历史翻页前插或初次切会话加载产生误动效。
 */
import { ref, watch } from 'vue';

/** 返回包含本轮最新尾部追加消息 ID 的响应式集合 */
export function useMessageArrivals(ids: () => number[]) {
  const arrived = ref(new Set<number>());
  watch(ids, (next, old) => {
    // 定位旧列表末尾 ID 在新列表中的位置；若找不到（如切换会话或重置）则视作非增量追加，不触发入场集合
    const tail = old.at(-1);
    const index = tail === undefined ? -1 : next.indexOf(tail);
    arrived.value = new Set(index < 0 ? [] : next.slice(index + 1));
  });
  return arrived;
}
