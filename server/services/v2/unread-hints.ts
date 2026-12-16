// 本文件提供未读汇总变更提示（Hint）的进程内去重队列与异步批刷调度器。
// 业务写接口在数据库事务提交后仅调用 hintUser / hintAudience 入队目标标识，
// 由外层注入的 deliver 回调在下一轮事件循环（setImmediate）中异步查询最新未读并推送给在线客户端。

// 需要广播未读更新提示的群体作用域类型
type Audience = 'channel' | 'channelTransition' | 'group' | 'moderation';
// 未读刷新提示载荷：定向单个用户或面向某群体作用域
type Hint = {scope: 'user', id: number} | {scope: Audience, id?: number};
// 由推送服务在启动时注册的实际投递处理器
let publish: ((hint: Hint) => Promise<void>) | undefined;
// 按 `${scope}/${id}` 去重的待投递队列（上限 256，防止异常积压）
const pending = new Map<string, Hint>();
// 标记是否已调度 setImmediate 刷盘，避免重复安排微任务
let scheduled = false;

/** 注册未读提示的异步投递回调（由实时消息推送模块在服务初始化阶段安装）。 */
export function installUnreadDelivery(deliver: (hint: Hint) => Promise<void>) {
  publish = deliver;
}

/** 依次消费当前队列中的全部未读提示；单条投递失败不影响后续条目（客户端 HTTP 轮询可兜底对齐）。 */
async function drain() {
  try {
    for (const [key, hint] of pending) {
      pending.delete(key);
      try { await publish?.(hint); } catch { /* HTTP reconciles missed hints. */ }
    }
  } finally { scheduled = false; }
}

/**
 * 将提示按目标键去重写入待投递队列，并在尚未调度时通过 `setImmediate` 延迟合并触发。
 * 未注册投递器或队列已满 256 条时主动丢弃，避免阻塞核心写链路或耗尽内存。
 */
function enqueue(hint: Hint) {
  if (!publish || pending.size >= 256) return;
  pending.set(hint.scope + '/' + (hint.id ?? ''), hint);
  if (!scheduled) {
    scheduled = true;
    setImmediate(() => { void drain(); });
  }
}

// Writers enqueue only identities after commit. The publisher owns its reads.
/** 通知单个指定用户重新同步未读汇总。 */
export function hintUser(id: number) { enqueue({scope: 'user', id}); }
/** 通知指定频道、群组或平台审核员群体重新同步未读汇总。 */
export function hintAudience(scope: Audience, id?: number) { enqueue({scope, id}); }
