/**
 * 未读权限变更与退群 HTTP 回执捕获桥接模块。
 *
 * 职责与核心流程：
 * - 由 `plugins/00.unread-summary.client.ts` 按当前登录归属向 `unreadAccessObservers` 注册失效回调；
 * - 由底层 API 客户端在发出请求前调用 `captureUnreadAccess`，仅关注审核、群组与聊天三类受权限影响的 v2 路径；
 * - 响应返回 403（失去访问权）或退群/删群 DELETE 请求成功（2xx）且归属回调未变化时，触发未读汇总立即重拉，
 *   消除已无权访问频道/群组/审核队列的残留未读红点。
 */
// Capture the owner at request start: an old authorization receipt cannot
// invalidate the new account even if the user switches away and back.
// 按 Nuxt 应用实例保存当前登录账号对应的未读失效回调（WeakMap 随应用实例回收）
export const unreadAccessObservers = new WeakMap<object, () => void>();

/**
 * 在业务 HTTP 请求开始时捕获当前未读归属回调，返回在收到响应状态码时调用的收尾钩子。
 * 若请求路径与审核/群组/聊天权限范围无关，或当前无活跃观察者，则返回 `undefined`。
 */
export function captureUnreadAccess(app: object, path: string, method: string) {
  const owner = unreadAccessObservers.get(app);
  // 仅监控可能影响未读可见性边界的审核、群组与聊天 v2 接口
  if (!owner || !/^\/api\/v2\/(?:moderation|groups|chat)(?:\/|$)/.test(path)) return;
  // 识别解散群组或当前用户主动退群的 DELETE 操作
  const leaving = method === 'DELETE' && /^\/api\/v2\/groups\/\d+(?:\/members\/current)?$/.test(path);
  return (status: number) => {
    // 仅当响应返回 403 失权或退群成功，且当前观察者仍与请求发起时的归属严格一致时才触发失效
    if ((status === 403 || (leaving && status >= 200 && status < 300)) &&
        unreadAccessObservers.get(app) === owner) owner();
  };
}
