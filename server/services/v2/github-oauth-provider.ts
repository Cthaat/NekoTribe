// GitHub OAuth 2.0 外部提供方交互封装模块。
// 职责：读取并强校验 OAuth 环境变量、构造带 PKCE (S256) 的授权地址、有界读取上游 JSON 响应，
// 以及完成 authorization code 换取 access_token 与 GitHub 用户身份（id/login）核验。

import { createHash } from 'node:crypto';
import policy from '../../../specifications/requirements/github-oauth.json';
import { v2ServiceUnavailable } from '../../utils/auth-entry-errors';

/** GitHub OAuth 客户端配置。 */
interface GitHubConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** 经 GitHub API 核验后的用户最小身份信息。 */
export interface GitHubIdentity {
  id: string;
  login: string;
}

/**
 * 读取并严格校验 GitHub OAuth 环境变量配置。
 * 回调地址必须精确匹配 `/api/v2/auth/oauth/github/callback`，不含凭据/查询串/锚点，
 * 且仅允许 `https:` 协议（本地开发例外允许 `http://localhost`）；缺失或不合法时抛出 503。
 */
export function readGitHubConfig(): GitHubConfig {
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET?.trim();
  const url = URL.parse(process.env.GITHUB_OAUTH_REDIRECT_URI?.trim() ?? '');
  if (!clientId || !clientSecret || !url || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/api/v2/auth/oauth/github/callback' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))) return v2ServiceUnavailable();
  return { clientId, clientSecret, redirectUri: url.href };
}

/**
 * 构造 GitHub OAuth 授权跳转 URL。
 * 使用 PKCE S256（对 `verifier` 做 SHA-256 + base64url），关闭 GitHub 侧注册入口且申请最小空 scope。
 */
export function githubAuthorizationUrl(config: GitHubConfig, state: string, verifier: string): string {
  const target = new URL(policy.endpoints.authorize);
  target.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri, state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    allow_signup: 'false', scope: '',
  }).toString();
  return target.href;
}

/**
 * 以流式字节上限安全读取外部提供方返回的 JSON 对象，防止异常大响应导致内存耗尽。
 * 非 2xx 响应、声明/实际字节数超过 `policy.providerBodyMaxBytes` 或非 JSON 对象均返回 null。
 */
async function providerJson(response: Response): Promise<Record<string, unknown> | null> {
  // 预检 HTTP 状态与 Content-Length，提前取消响应流以释放连接
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > policy.providerBodyMaxBytes) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const buffers: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      // 针对无 Content-Length 或伪造响应头的分块流执行实时字节上限保护
      if (total > policy.providerBodyMaxBytes) { await reader.cancel(); return null; }
      buffers.push(value);
    }
    const data: unknown = JSON.parse(Buffer.concat(buffers, total).toString('utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } finally { reader.releaseLock(); }
}

/**
 * 使用回调授权码与 PKCE verifier 向 GitHub 完成令牌交换并拉取用户资料。
 * 两步请求共享总超时信号且禁用重定向（`redirect: 'error'`，防止凭证沿重定向泄露）；
 * 任何网络超时、令牌格式不合法或资料字段异常均收敛为返回 null。
 */
export async function verifyGitHubCode(config: GitHubConfig, code: string, verifier: string, request = fetch): Promise<GitHubIdentity | null> {
  const signal = AbortSignal.timeout(policy.providerTimeoutMs);
  try {
    // 第一步：提交授权码与 PKCE code_verifier 换取 access_token
    const exchange = await providerJson(await request(policy.endpoints.exchange, {
      method: 'POST', redirect: 'error', signal,
      headers: { Accept: 'application/json', 'User-Agent': 'NekoTribe OAuth' },
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
        redirect_uri: config.redirectUri, code, code_verifier: verifier }),
    }));
    const token = exchange?.access_token;
    // 严格校验 token 字符集与长度，避免后续拼装 Authorization 头时注入非法字符
    if (typeof token !== 'string' || !/^[A-Za-z0-9._-]{1,2048}$/u.test(token)) return null;
    // 第二步：持 Bearer 令牌请求 GitHub 用户接口核验唯一数字 ID 与登录名
    const profile = await providerJson(await request(policy.endpoints.profile, {
      redirect: 'error', signal,
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'NekoTribe OAuth' },
    }));
    if (!profile || typeof profile.id !== 'number' || !Number.isSafeInteger(profile.id) || profile.id <= 0 ||
        typeof profile.login !== 'string' || !profile.login.trim() || Array.from(profile.login.trim()).length > 80) return null;
    return { id: String(profile.id), login: profile.login.trim() };
  } catch { return null; }
}
