/**
 * 私信消息视口可见性与已读上报观测器（app/composables/useDirectMessageViewport.ts）
 * 职责：绑定私信列表容器与外层滚动视口，在切换会话列表节点时自动滚动至底部最新消息，
 * 并借助 IntersectionObserver 监听对方消息行（`data-incoming-direct-message-id`）进入视口，
 * 批量汇总当前可见的最大消息 ID 上报已读回执。
 */
import { onBeforeUnmount, watch, type Ref } from 'vue';

/**
 * 监听私信列表视口内的对方来信曝光并触发已读回调。
 *
 * @param list 消息列表根 DOM 引用
 * @param messageKey 代表当前会话或消息集合变化的响应式键（变化时重新挂载观察目标）
 * @param enabled 控制是否启用观测与上报的 getter（如窗口激活且已登录）
 * @param report 上报本次曝光批次中最大来信 ID 的回调
 */
export function useDirectMessageViewport(
  list: Ref<HTMLElement | null>,
  messageKey: () => string,
  enabled: () => boolean,
  report: (messageId: number) => void,
) {
  let observer: IntersectionObserver | null = null;
  let previousList: HTMLElement | null = null;

  // 重建观察器：定位滚动视口，首次切换到新列表节点时滚至底部，并监听所有来信 DOM 节点
  const observe = () => {
    observer?.disconnect();
    const body = list.value;
    if (!body || !enabled() || typeof IntersectionObserver === 'undefined') {
      previousList = null;
      return;
    }
    const viewport = body.closest('[data-slot="scroll-area-viewport"]');
    if (!viewport) return;
    // 列表宿主变更（如切换私聊会话）时默认定位到最新消息底部
    if (previousList !== body) viewport.scrollTop = viewport.scrollHeight;
    previousList = body;
    observer = new IntersectionObserver(entries => {
      if (list.value !== body || !enabled()) return;
      // 单次回调可能同时曝光多条消息，取可见来信中的最大 ID 合并上报以减少请求频次
      const last = Math.max(0, ...entries.filter(item => item.isIntersecting && item.intersectionRatio > 0)
        .map(item => Number((item.target as HTMLElement).dataset.incomingDirectMessageId)));
      if (last > 0) report(last);
    }, { root: viewport });
    body.querySelectorAll('[data-incoming-direct-message-id]').forEach(row => observer?.observe(row));
  };

  // 在 DOM 更新完成后（flush: 'post'）重新扫描消息节点并绑定观察器
  watch([list, messageKey, enabled], observe, { flush: 'post' });
  onBeforeUnmount(() => observer?.disconnect());
}
