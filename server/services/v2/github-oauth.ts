// GitHub OAuth 登录与账号绑定核心服务。
// 核心流程：发起授权（生成独立 flow_id/flow_key/state/verifier 并仅存摘要）-> 浏览器回调认领并校验 code ->
// 发起端轮询完成（消费一次性流程，登录签发会话或绑定当前账号）；同时提供绑定查询与防锁死解绑能力。
// 关键不变量：回调核验期间不持有数据库锁，绑定/解绑通过用户行锁串行化并确保至少保留一种登录凭证。

import { createHash, randomBytes } from 'node:crypto';
import { getQuery, setResponseHeader, setResponseStatus } from 'h3';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/github-oauth.json';
import passkeyPolicy from '../../../specifications/requirements/passkey-auth.json';
import { requireFeatureSchema } from '../../database/readiness';
import { readBoundedJsonObject } from '../../utils/bounded-json';
import type { V2DbRecord } from '../../utils/v2';
import {
  v2Auth, v2BadRequest, v2Conflict, v2DateString, v2Execute, v2Forbidden, v2NotFound,
  v2Number, v2Ok, v2One, v2RouterParam, v2ServerError, v2String, v2Unauthorized, v2WithConnection,
} from '../../utils/v2';
import { v2LoginAfterVerifiedCredential } from './auth';
import { hasPasswordLogin } from './passkey-auth';
import { githubAuthorizationUrl, readGitHubConfig, verifyGitHubCode } from './github-oauth-provider';
import type { GitHubIdentity } from './github-oauth-provider';

/** OAuth 流程用途：未登录态登录（login）或已登录态绑定账号（link）。 */
type Purpose = 'login' | 'link';

/** 对外返回的 GitHub 账号绑定摘要。 */
interface GitHubLink {
  github_user_id: string;
  github_login: string;
  linked_at: string;
}

/** 轮询完成接口的联合返回状态：等待回调、绑定完成或登录完成。 */
type FlowCompletion = { status: 'pending' } | { status: 'completed'; link: GitHubLink } |
  { status: 'completed'; login: V2LoginData };

const { sql } = policy;
/** 浏览器回调落地页静态 HTML（纯展示提示，配合严格 CSP 禁止脚本与内嵌）。 */
const callbackPage = '<!doctype html><html lang="zh"><meta charset="utf-8"><title>NekoTribe</title><main><h1>返回 NekoTribe</h1><p>请在原来的应用或标签页查看授权结果。</p><p>Return to NekoTribe to see the authorization result.</p></main></html>';
/** 生成加密随机的 base64url 令牌。 */
const nonce = () => randomBytes(policy.nonceBytes).toString('base64url');
/** 计算令牌的 SHA-256 十六进制摘要（数据库仅存储 state 与 flow_key 的摘要）。 */
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * 严格校验规范化 base64url 随机令牌（长度精确 43 字符且往返编码一致），
 * 防止非规范尾部比特等价变体绕过比较或校验。
 */
function validNonce(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value)) return false;
  const data = Buffer.from(value, 'base64url');
  return data.length === policy.nonceBytes && data.toString('base64url') === value;
}

/** 为所有 OAuth 敏感响应禁用缓存，防止授权令牌或状态被中间层留存。 */
function privateResponse(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
}

/**
 * 根据流程用途确定流程归属上下文：
 * - `login` 不绑定特定用户/会话；
 * - `link` 必须绑定当前已认证的 `userId` 与 `sessionId`，防止跨会话劫持绑定结果。
 */
function flowOwner(event: H3Event, purpose: Purpose) {
  if (purpose === 'login') return { owner_user_id: null, owner_session_id: null };
  const auth = v2Auth(event);
  if (!auth.sessionId) return v2Unauthorized();
  return { owner_user_id: auth.userId, owner_session_id: auth.sessionId };
}

/** 将数据库绑定行映射为标准 `GitHubLink` 对象。 */
function linkSummary(row: V2DbRecord): GitHubLink {
  return { github_user_id: v2String(row.GITHUB_USER_ID), github_login: v2String(row.GITHUB_LOGIN),
    linked_at: v2DateString(row.LINKED_AT) ?? '' };
}

/** 轻量级显式事务包装器：成功提交，异常回滚并透传原始错误。 */
async function transaction<T>(connection: Connection, action: () => Promise<T>): Promise<T> {
  try {
    const value = await action();
    await connection.commit();
    return value;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

/**
 * 启动 GitHub OAuth 授权流程（登录或账号绑定）。
 * 生成四组互不关联的随机值：
 * - `flowId` / `flowKey` 返回发起端用于后续轮询认领结果；
 * - `state` 用于回调防 CSRF（仅存哈希）；
 * - `verifier` 用于 PKCE S256 挑战（回调核验时取用）。
 * 在写入新流程前同步清理过期记录。
 */
export async function v2StartGitHubOAuth(event: H3Event, connection: Connection, purpose: Purpose) {
  privateResponse(event);
  const owner = flowOwner(event, purpose);
  const config = readGitHubConfig();
  await requireFeatureSchema(connection, 'github-oauth');
  const flowId = nonce();
  const flowKey = nonce();
  const state = nonce();
  const verifier = nonce();
  await transaction(connection, async () => {
    await v2Execute(connection, sql.prune, {}, false);
    if (await v2Execute(connection, sql.begin, {
      flow_id: flowId, purpose, ...owner, state_hash: digest(state), flow_key_hash: digest(flowKey),
      pkce_verifier: verifier, ttl_seconds: policy.ttlSeconds,
    }, false) !== 1) v2ServerError();
  });
  return v2Ok({ flow_id: flowId, flow_key: flowKey, authorization_url: githubAuthorizationUrl(config, state, verifier),
    expires_in: policy.ttlSeconds });
}

/**
 * 在短事务内按 `state_hash` 锁定并抢占待回调的流程（将状态推进至 checking）。
 * 提前提交释放行锁后再请求外部 GitHub API，既防止回调重放，又避免外部网络耗时阻塞数据库锁。
 */
async function claimCallback(connection: Connection, state: string) {
  return transaction(connection, async () => {
    const flow = await v2One(connection, sql.callbackLock, { state_hash: digest(state) });
    if (!flow) return null;
    const id = v2String(flow.FLOW_ID);
    const verifier = v2String(flow.PKCE_VERIFIER);
    if (await v2Execute(connection, sql.callbackClaim, { flow_id: id }, false) !== 1) return null;
    return { id, verifier };
  });
}

/**
 * 处理 GitHub OAuth 浏览器回调请求（仅接受 GET）。
 * 响应头强制设置 `no-referrer` 与严格 CSP 防止授权码泄露或被嵌套点击劫持；
 * 采用“短事务认领 -> 无锁调用 GitHub 核验 -> 独立连接写回 verified/failed 状态”三段式流程，
 * 无论成功或失败均返回静态中英双语提示页。
 */
export async function v2GitHubCallback(event: H3Event) {
  privateResponse(event);
  setResponseHeader(event, 'Referrer-Policy', 'no-referrer');
  setResponseHeader(event, 'Content-Type', 'text/html; charset=utf-8');
  setResponseHeader(event, 'Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  const reply = (status: number) => { setResponseStatus(event, status); return callbackPage; };
  if (event.method !== 'GET') return reply(405);
  const { state, code, error } = getQuery(event);
  // error 非空表示用户在 GitHub 侧拒绝或授权失败，此时允许缺少 code
  const denied = typeof error === 'string' && error.length > 0;
  if (!validNonce(state) || (error !== undefined && !denied) ||
      (!denied && (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/u.test(code)))) return reply(400);
  try {
    const config = readGitHubConfig();
    // 阶段一：短事务内原子认领 state 对应的流程并取出 PKCE verifier
    const { data: flow } = await v2WithConnection(event, async connection => {
      await requireFeatureSchema(connection, 'github-oauth');
      return v2Ok(await claimCallback(connection, state));
    });
    if (!flow) return reply(401);
    // 阶段二：在不持有数据库连接的前提下向 GitHub 换取令牌并核验用户身份
    const identity = !denied && typeof code === 'string' ? await verifyGitHubCode(config, code, flow.verifier) : null;
    // 阶段三：写回最终核验状态（verified 或 failed），供发起端轮询消费
    const { data: updated } = await v2WithConnection(event, async connection => v2Ok(await v2Execute(connection, sql.callbackFinish, {
      flow_id: flow.id, status: identity ? 'verified' : 'failed', github_user_id: identity?.id ?? null,
      github_login: identity?.login ?? null,
    })));
    return reply(updated === 1 && identity ? 200 : 401);
  } catch { return reply(503); }
}

/**
 * 按 `(flow_id, flow_key_hash, purpose, owner)` 锁定并尝试消费 OAuth 流程。
 * - 若回调尚未完成（`pending` 或 `checking`），返回 null 告知客户端继续轮询；
 * - 若已到达终态（`verified` 或 `failed`），立即标记为已消费，确保单次有效防重放。
 */
async function finishFlow(connection: Connection, owner: ReturnType<typeof flowOwner>, purpose: Purpose, id: string, key: string) {
  return transaction(connection, async () => {
    const flow = await v2One(connection, sql.completeLock, { flow_id: id, flow_key_hash: digest(key), purpose, ...owner });
    if (!flow) v2Unauthorized();
    const status = v2String(flow.STATUS);
    if (status === 'pending' || status === 'checking') return null;
    if (await v2Execute(connection, sql.completeConsume, { flow_id: id }, false) !== 1) v2ServerError();
    return { id: v2String(flow.GITHUB_USER_ID), login: v2String(flow.GITHUB_LOGIN), verified: status === 'verified' };
  });
}

/**
 * 将已核验的 GitHub 身份绑定到指定本地用户。
 * 通过 `passkeyPolicy.sql.lockOwner` 锁定用户行串行化并发凭证变更；
 * 重复绑定同一个 GitHub 账号幂等返回现有记录，绑定不同 GitHub 账号或触发唯一键冲突（ORA-00001）均返回 409。
 */
async function bindAccount(connection: Connection, userId: number, account: GitHubIdentity) {
  try {
    return await transaction(connection, async () => {
      const owner = { user_id: userId };
      if (!await v2One(connection, passkeyPolicy.sql.lockOwner, owner)) v2Forbidden('账号不可用');
      const existing = await v2One(connection, sql.linkForUser, owner);
      if (existing) {
        if (existing.GITHUB_USER_ID !== account.id) v2Conflict('GitHub 账号已绑定');
        return linkSummary(existing);
      }
      if (await v2Execute(connection, sql.linkCreate, { ...owner, github_user_id: account.id, github_login: account.login }, false) !== 1) v2ServerError();
      const linked = await v2One(connection, sql.linkForUser, owner);
      if (!linked) v2ServerError();
      return linkSummary(linked);
    });
  } catch (error) {
    // 捕获该 GitHub 账号已被其他本地用户绑定的唯一约束冲突
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ORA-00001') v2Conflict('GitHub 账号已绑定');
    throw error;
  }
}

/**
 * 发起端携带 `flow_id` 与 `flow_key` 轮询或完成 GitHub OAuth 流程。
 * - 未完成时返回 `{ status: 'pending' }`；
 * - 核验失败或身份字段不完整返回 401；
 * - `link` 模式执行账号绑定，`login` 模式按绑定记录定位本地用户并签发登录会话。
 */
export async function v2CompleteGitHubOAuth(event: H3Event, connection: Connection, purpose: Purpose): Promise<V2Response<FlowCompletion>> {
  privateResponse(event);
  const owner = flowOwner(event, purpose);
  const id = v2RouterParam(event, 'flow_id');
  const body = await readBoundedJsonObject(event, 4096, 'GitHub 授权参数错误');
  if (!validNonce(id) || !validNonce(body.flow_key)) v2BadRequest('GitHub 授权参数错误');
  readGitHubConfig();
  await requireFeatureSchema(connection, 'github-oauth');
  const verified = await finishFlow(connection, owner, purpose, id, body.flow_key);
  if (!verified) return v2Ok({ status: 'pending' as const });
  if (!verified.verified || !verified.id || !verified.login) v2Unauthorized();
  // 已登录绑定模式：写入绑定表并返回绑定摘要
  if (owner.owner_user_id !== null) {
    return v2Ok({ status: 'completed' as const, link: await bindAccount(connection, owner.owner_user_id, verified) });
  }
  // 登录模式：仅允许已预先绑定本地账号的 GitHub 用户登录（不自动创建账号）
  const link = await v2One(connection, sql.linkForGitHub, { github_user_id: verified.id });
  if (!link) v2Unauthorized();
  const { data: login } = await v2LoginAfterVerifiedCredential(event, connection, v2Number(link.USER_ID), body.remember_me === true);
  return v2Ok({ status: 'completed' as const, login });
}

/**
 * 查询当前登录用户的 GitHub 账号绑定状态，未绑定时返回 `{ link: null }`。
 */
export async function v2GetGitHubLink(event: H3Event, connection: Connection) {
  privateResponse(event);
  const auth = v2Auth(event);
  await requireFeatureSchema(connection, 'github-oauth');
  const row = await v2One(connection, sql.linkForUser, { user_id: auth.userId });
  return v2Ok({ link: row ? linkSummary(row) : null });
}

/**
 * 检查用户是否已注册可用 Passkey；若环境尚未部署 Passkey 表（ORA-00942）则视为 false。
 */
async function hasPasskey(connection: Connection, userId: number): Promise<boolean> {
  try { return v2Number((await v2One(connection, sql.passkeyCount, { user_id: userId }))?.TOTAL) > 0; }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ORA-00942') return false;
    throw error;
  }
}

/**
 * 解除当前登录用户的 GitHub 账号绑定。
 * 事务内锁定用户行并校验仍存在密码登录或至少一个 Passkey，防止解绑后账号彻底无法登录。
 */
export async function v2DeleteGitHubLink(event: H3Event, connection: Connection) {
  privateResponse(event);
  const auth = v2Auth(event);
  await requireFeatureSchema(connection, 'github-oauth');
  const args = { user_id: auth.userId };
  await transaction(connection, async () => {
    const owner = await v2One(connection, passkeyPolicy.sql.lockOwner, args);
    if (!owner) v2Forbidden('账号不可用');
    if (!await v2One(connection, sql.linkForUser, args)) v2NotFound('GitHub 绑定不存在');
    // 防止账号锁死：无密码且无 Passkey 时禁止解绑唯一的第三方登录方式
    if (!hasPasswordLogin(owner.PASSWORD_HASH) && !await hasPasskey(connection, auth.userId)) v2Conflict('请保留至少一种登录方式');
    if (await v2Execute(connection, sql.linkRemove, args, false) !== 1) v2NotFound('GitHub 绑定不存在');
  });
  return v2Ok(null);
}
