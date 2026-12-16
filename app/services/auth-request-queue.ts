/**
 * 认证操作串行请求队列与账号身份版本协调器。
 *
 * 职责与核心流程：
 * - 通过 `WeakMap` 为每个 Nuxt 应用实例维护独立队列，保证 SSR 并发请求之间绝不串用认证状态；
 * - 使用单调递增的 `revision` 与 `pendingIdentityChanges` 计数跟踪登录/登出等身份切换事务；
 * - 区分通用串行任务（`run`）、身份变更任务（`runIdentityChange`）与受当前身份约束的任务（`runForCurrentIdentity`），
 *   一旦身份切换发生即以 `AbortError` 中止排队中或已过期的认证操作，并隔离通知下游观察者（未读同步、桌面通知等）。
 */
/** One queue per Nuxt app; never share authentication work between SSR users. */
export class AuthRequestQueue {
  // 单调递增的身份修订版本号，每次身份变更边界递增
  private version = 0;
  // 正在执行或排队的身份变更操作数量，大于 0 表示当前账号归属处于过渡期
  private pendingIdentityChanges = 0;
  private readonly observers = new Set<() => void>();
  /** 当前身份修订号，供外部快照比对以识别异步回调是否已跨账号过期。 */
  get revision(): number { return this.version; }
  /** 当前是否存在尚未结束的身份切换（登录/登出/清空登录态）。 */
  get isIdentityChanging(): boolean { return this.pendingIdentityChanges > 0; }
  /** 注册身份状态变化监听器，返回对应的注销函数。 */
  subscribe(observer: () => void): () => void {
    this.observers.add(observer);
    return () => { this.observers.delete(observer); };
  }
  /** 广播身份变更通知；基于快照遍历并捕获观察者异常，防止 UI 回调打断认证流程。 */
  private notify(): void {
    for (const observer of [...this.observers]) {
      if (!this.observers.has(observer)) continue;
      try { observer(); } catch { /* UI observers must not interrupt authentication. */ }
    }
  }
  /** 主动推进身份版本号并广播通知，令所有旧身份修订号对应的进行中操作失效。 */
  beginIdentityChange(): number {
    const revision = ++this.version;
    this.notify();
    return revision;
  }
  // 串行化尾节点 Promise，确保所有认证动作按入队顺序依次执行
  private pending: Promise<void> = Promise.resolve();

  /** 将异步认证动作排入 FIFO 串行队列执行；前序失败不会阻断后续任务出队。 */
  run<T>(action: () => Promise<T>): Promise<T> {
    const result = this.pending.then(action);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * 串行执行登录/登出等会改变账号身份的操作：
   * 立即累加切换计数并递增修订号，结束时递减计数并再次广播通知。
   */
  runIdentityChange<T>(action: () => Promise<T>): Promise<T> {
    this.pendingIdentityChanges++;
    this.beginIdentityChange();
    return this.run(action).finally(() => {
      this.pendingIdentityChanges--;
      this.notify();
    });
  }

  /**
   * 在当前账号身份有效的前提下串行执行操作（如会话校验、刷新或当前账号敏感请求）。
   * 若入队时已有身份变更在进行，或执行前后 `revision` 已变化，则抛出 `AbortError` 拒绝操作。
   */
  runForCurrentIdentity<T>(action: () => Promise<T>): Promise<T> {
    const revision = this.revision;
    const cancelled = (): Error => {
      const error = new Error('Authentication action superseded');
      error.name = 'AbortError';
      return error;
    };
    // During login/logout intent, the currently rendered account is ambiguous.
    // 登录或登出切换期间当前视图归属尚不明确，直接快速拒绝绑定旧身份的操作
    if (this.pendingIdentityChanges > 0) return Promise.reject(cancelled());
    const assertCurrent = (): void => {
      if (this.revision !== revision) throw cancelled();
    };
    return this.run(async () => {
      // 出队开始前、异步完成返回前及抛出原始错误前均校验版本，确保过期请求统一表现为 AbortError
      assertCurrent();
      try {
        const result = await action();
        assertCurrent();
        return result;
      } catch (error) {
        assertCurrent();
        throw error;
      }
    });
  }
}

// 以 Nuxt 应用实例（或测试宿主对象）为键存储专属队列，随宿主释放自动回收
const queues = new WeakMap<object, AuthRequestQueue>();

/** 获取或懒创建绑定于指定宿主对象的 `AuthRequestQueue` 实例。 */
export function authQueueFor(owner: object): AuthRequestQueue {
  let queue = queues.get(owner);
  if (!queue) {
    queue = new AuthRequestQueue();
    queues.set(owner, queue);
  }
  return queue;
}
