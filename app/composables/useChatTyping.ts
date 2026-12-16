/**
 * 聊天室与私信“正在输入”状态机（app/composables/useChatTyping.ts）
 * 职责：管理本地输入态的节流上报（`typing_start`）与空闲自动停止（1800ms 后发 `typing_stop`），
 * 接收并维护远端正在输入成员集合及 TTL 过期清理定时器，对外输出当前活跃输入人数 `typingCount`。
 * 当会话范围切换或组件卸载时自动清理状态，避免残留幽灵输入提示。
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import settings from '../../specifications/requirements/chat-realtime-details.json';
import type { RealtimeMessage } from './useRealtimeSocket';

/**
 * 为指定聊天作用域（群频道 `channel_id` 或私聊会话 `conversation_id`）创建输入态控制器。
 *
 * @param scope 作用域字段名，决定发送/匹配实时事件时的负载键
 * @param scopeId 返回当前激活频道或会话 ID 的 getter
 * @param userId 返回当前登录用户 ID 的 getter，用于过滤自身回环事件
 * @param send 底层实时通道发送函数，返回是否成功入队发送
 */
export function useChatTyping(
  scope: 'channel_id' | 'conversation_id',
  scopeId: () => number | null | undefined,
  userId: () => number,
  send: (event: Record<string, unknown>) => boolean,
) {
  const typingCount = ref(0);
  // 记录远端各用户最近一次有效输入事件时间戳与状态，用于乱序过滤和 TTL 过期计算
  const senders = new Map<number, { at: number; typing: boolean }>();
  // 记录本地最近一次已成功上报 typing_start 的作用域与时间，用于最小间隔节流与配对 stop
  let local: { scope: number; at: number } | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  /** 取消空闲定时器；若本地曾上报过输入中，则向原作用域补发 typing_stop */
  function stop() {
    clearTimeout(idleTimer);
    if (local) send({ type: 'typing_stop', data: { [scope]: local.scope } });
    local = null;
  }

  /** 由输入框编辑事件调用：在激活输入时按最小间隔节流发送 typing_start 并顺延空闲超时 */
  function edit(active: boolean) {
    const id = scopeId();
    if (!active || !id) { stop(); return; }
    const now = Date.now();
    if ((!local || now - local.at >= settings.typing_min_interval_ms) &&
        send({ type: 'typing_start', data: { [scope]: id } })) local = { scope: id, at: now };
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, 1800);
  }

  /** 扫描并移除超过 typing_ttl_ms 的过期记录，更新输入人数并预约下一次最早过期检查 */
  function updateCount() {
    clearTimeout(expiryTimer);
    const now = Date.now();
    let expires = Infinity;
    let count = 0;
    for (const [sender, activity] of senders) {
      const expiry = activity.at + settings.typing_ttl_ms;
      if (expiry <= now) { senders.delete(sender); continue; }
      if (activity.typing) count++;
      expires = Math.min(expires, expiry);
    }
    typingCount.value = count;
    if (Number.isFinite(expires)) expiryTimer = setTimeout(updateCount, expires - now);
  }

  /** 处理实时通道下发的 typing_start / typing_stop 帧，校验作用域、合法发送者与时间戳单调递增 */
  function receive(event: RealtimeMessage) {
    const { data, timestamp: at } = event;
    const sender = data?.user_id;
    if ((event.type !== 'typing_start' && event.type !== 'typing_stop') || !scopeId() ||
        data?.[scope] !== scopeId() || typeof sender !== 'number' || !Number.isSafeInteger(sender) || sender <= 0 ||
        sender === userId() || typeof at !== 'number' || at <= (senders.get(sender)?.at ?? 0)) return;
    // 将事件时间钳制至不晚于本地当前时间，防止远端时钟超前导致 TTL 无限拉长
    senders.set(sender, { at: Math.min(at, Date.now()), typing: event.type === 'typing_start' });
    updateCount();
  }

  /** 清空远端输入列表与本地状态；announce 为 true 时先向原会话广播停止输入 */
  function reset(announce: boolean) {
    if (announce) stop();
    else { clearTimeout(idleTimer); local = null; }
    senders.clear();
    updateCount();
  }

  // 切换会话或卸载时主动通知停止输入；切换账号时静默清空，避免以新身份向旧会话发包
  watch(scopeId, () => reset(true), { flush: 'sync' });
  watch(userId, () => reset(false), { flush: 'sync' });
  onBeforeUnmount(() => reset(true));
  return { edit, receive, stop, reset, typingCount };
}
