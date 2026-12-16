// GitHub OAuth 登录与账号绑定客户端：实现基于 PKCE 的弹窗授权流（创建流 -> 校验授权 URL -> 轮询完成回执），
// 以及已登录账号的 GitHub 绑定查询与解绑；登录流程通过认证队列与身份修订号防并发覆盖。
import type { V2LoginData } from '@/types/v2';
import { authQueueFor } from '@/services/auth-request-queue';
import { authMutation } from './auth-mutation';
import { v2RequestData } from './client';

// 当前账号已绑定的 GitHub 身份信息
export interface GitHubLink {
  github_user_id: string;
  github_login: string;
  linked_at: string;
}

// 后端初始化 OAuth 授权流返回的一次性凭据与授权跳转地址
interface GitHubFlow {
  flow_id: string;
  flow_key: string;
  authorization_url: string;
  expires_in: number;
}

// 调用方提供的生命周期控制句柄：用于感知取消信号、检查当前交互是否被新操作替代以及驱动弹窗跳转
interface FlowClient {
  signal: AbortSignal;
  current: () => boolean;
  open: (url: string) => void;
}

type LoginReceipt = { status: 'completed'; login: V2LoginData };
type BindingReceipt = { status: 'completed'; link: GitHubLink };
type Pending = { status: 'pending' };

const loginFlows = '/api/v2/auth/oauth/github/login/flows';
const linkPath = '/api/v2/users/me/oauth/github';
// 校验 32 字节 Base64URL 编码（固定 43 字符）的随机防重放参数（flow_id / flow_key / state / code_challenge）
const nonce = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);

// 在用户点击事件的同步调用栈内预先打开空白弹窗以绕过拦截器，并切断 opener 引用防反向页面劫持
export function openGitHubWindow() {
  const popup = window.open('about:blank', '_blank', 'popup');
  if (!popup) throw new Error('GitHub popup blocked');
  popup.opener = null;
  return { open: (url: string) => { popup.location.href = url; }, close: () => popup.close() };
}

// 检查本次授权流程是否仍有效（未中止且未被新流程顶替），否则抛出标准 AbortError 终止轮询
function assertCurrent(client: FlowClient) {
  if (client.signal.aborted || !client.current()) throw new DOMException('GitHub action superseded', 'AbortError');
}

// 可被 AbortSignal 立即打断的 1.2 秒轮询退避等待
function pause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('GitHub action superseded', 'AbortError')); return; }
    const abort = () => { clearTimeout(timer); reject(new DOMException('GitHub action superseded', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 1200);
    signal.addEventListener('abort', abort, { once: true });
  });
}

// 严格白名单校验 GitHub OAuth 授权地址：仅允许官方 authorize 路径、无嵌入式凭据/锚点、PKCE S256 且不申请额外 scope
function allowedGitHubUrl(flow: GitHubFlow): string {
  let url: URL | null = null;
  try { if (typeof flow?.authorization_url === 'string') url = new URL(flow.authorization_url); } catch { /* Invalid provider URI. */ }
  if (!nonce(flow?.flow_id) || !nonce(flow?.flow_key) || !Number.isSafeInteger(flow.expires_in) ||
      flow.expires_in < 1 || flow.expires_in > 300 || !url || url.origin !== 'https://github.com' ||
      url.pathname !== '/login/oauth/authorize' || url.username || url.password || url.hash ||
      !nonce(url.searchParams.get('state')) || !nonce(url.searchParams.get('code_challenge')) ||
      (url.searchParams.get('scope') ?? '') !== '' || url.searchParams.get('code_challenge_method') !== 'S256') {
    throw new Error('Invalid GitHub authorization response');
  }
  return url.href;
}

// 执行通用 GitHub OAuth 流闭环（登录与绑定共用）：创建流 -> 弹窗跳转 -> 按有效期轮询完成端点直到返回 completed
async function completeGitHub<T extends LoginReceipt | BindingReceipt>(flows: string, client: FlowClient, rememberMe?: boolean): Promise<T> {
  const app = useNuxtApp();
  assertCurrent(client);
  const flow = await v2RequestData<GitHubFlow>(flows, { method: 'POST', signal: client.signal });
  assertCurrent(client);
  client.open(allowedGitHubUrl(flow));
  const end = performance.now() + flow.expires_in * 1000;
  const body = { flow_key: flow.flow_key, ...(rememberMe === undefined ? {} : { remember_me: rememberMe }) };
  do {
    assertCurrent(client);
    // 轮询回调脱离同步上下文后，借助 app.runWithContext 恢复 Nuxt 请求上下文与插件访问能力
    const receipt = await app.runWithContext(() => v2RequestData<T | Pending, typeof body>(
      `${flows}/${encodeURIComponent(flow.flow_id)}/complete`, { method: 'POST', body, signal: client.signal },
    ));
    assertCurrent(client);
    if (receipt?.status === 'completed') return receipt;
    if (receipt?.status !== 'pending') throw new Error('Invalid GitHub completion');
    await pause(client.signal);
  } while (performance.now() < end);
  throw new Error('GitHub authorization expired');
}

// 使用 GitHub OAuth 登录：纳入身份切换认证队列，并比对队列 revision 防止中途发生其他登录/登出时回写脏会话
export function authenticateGitHub(client: FlowClient, rememberMe: boolean): Promise<V2LoginData> {
  const app = useNuxtApp();
  const identity = authQueueFor(app);
  const operation = authMutation(async () => {
    const receipt = await completeGitHub<LoginReceipt>(loginFlows,
      { ...client, current: () => client.current() && identity.revision === revision }, rememberMe);
    return receipt.login;
  }, true);
  // authMutation 同步递增身份修订号后记录本次任务对应的期望 revision
  const revision = identity.revision;
  return operation;
}

function validLink(link: GitHubLink): boolean {
  return typeof link?.github_user_id === 'string' && /^[1-9][0-9]{0,31}$/u.test(link.github_user_id) &&
    typeof link.github_login === 'string' && link.github_login.length > 0 && typeof link.linked_at === 'string';
}

// 为当前已登录账号绑定 GitHub 账号，并校验返回的 GitHub 绑定回执格式
export async function bindGitHub(client: FlowClient): Promise<GitHubLink> {
  const { link } = await completeGitHub<BindingReceipt>(`${linkPath}/flows`, client);
  if (!validLink(link)) throw new Error('Unconfirmed GitHub binding');
  return link;
}

// 查询当前账号的 GitHub 绑定状态（未绑定返回 null）
export async function getGitHubLink(): Promise<GitHubLink | null> {
  const data = await v2RequestData<{ link: GitHubLink | null }>(linkPath);
  if (!data || (data.link !== null && !validLink(data.link))) throw new Error('Invalid GitHub binding');
  return data.link;
}

// 解除当前账号的 GitHub 绑定，并断言服务端返回空回执
export async function unlinkGitHub(): Promise<void> {
  const result = await v2RequestData<null>(linkPath, { method: 'DELETE' });
  if (result !== null) throw new Error('Unconfirmed GitHub unlink');
}
