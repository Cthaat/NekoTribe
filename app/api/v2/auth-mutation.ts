// 认证变更串行调度辅助层：通过 Nuxt 应用级 authQueueFor 队列串行执行认证相关请求，
// 防止登录、登出、令牌刷新与会话敏感写操作并发竞争导致令牌或身份状态错乱。
import { useNuxtApp } from '#app';
import { authQueueFor } from '@/services/auth-request-queue';

// 在 Nuxt 上下文中排队执行认证变更；当 identityChange 为 true（如登录/2FA/登出）时走身份切换通道以作废旧会话挂起任务
export function authMutation<T>(
  action: () => Promise<T>,
  identityChange = false
): Promise<T> {
  const app = useNuxtApp();
  const queue = authQueueFor(app);
  const run = () => app.runWithContext(action);
  return identityChange ? queue.runIdentityChange(run) : queue.run(run);
}

// 绑定当前登录身份执行敏感写操作，若期间发生账号切换则由队列阻断过期请求
export function currentSessionMutation<T>(action: () => Promise<T>): Promise<T> {
  const app = useNuxtApp();
  return authQueueFor(app).runForCurrentIdentity(() => app.runWithContext(action));
}
