// WebAuthn Passkey 认证与凭证管理服务：提供注册/登录挑战签发、一次性挑战原子消费、凭证存储、
// 断言登录与凭证列表/安全删除能力。上游由 `/api/v2/auth/passkey/*` 与个人安全设置路由调用，
// 下游依赖 `passkey-webauthn.ts`（协议校验）、`auth.ts`（签发登录态）及 `passkey-auth.json` 策略 SQL。
import { randomBytes } from 'node:crypto';
import { setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/passkey-auth.json';
import githubPolicy from '../../../specifications/requirements/github-oauth.json';
import { requireFeatureSchema } from '../../database/readiness';
import { readBoundedJsonObject } from '../../utils/bounded-json';
import type { V2DbRecord } from '../../utils/v2';
import {
  v2Auth, v2BadRequest, v2Boolean, v2Conflict, v2DateString, v2Execute, v2Forbidden,
  v2NotFound, v2Number, v2Ok, v2One, v2RouterParam, v2Rows, v2ServerError, v2String, v2Unauthorized,
} from '../../utils/v2';
import { v2LoginAfterVerifiedCredential } from './auth';
import {
  authenticationOptions, registrationOptions, relyingParty, verifyPasskeyAuthentication, verifyPasskeyRegistration,
} from './passkey-webauthn';
import type { CredentialKey } from './passkey-webauthn';

// 挑战用途（注册新凭证 / 无密码登录）与脱敏后的 Passkey 列表摘要结构。
type Purpose = 'register' | 'login';
type CredentialResponse = AuthenticationResponseJSON | RegistrationResponseJSON;

interface PasskeySummary {
  credential_id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

const { sql } = policy;
const issuer = 'nuxt';
const passwordHashFormat = new RegExp(policy.passwordHashPattern, 'u');

// 标记响应为私有且禁止缓存，避免挑战值、凭证摘要或登录态被代理缓存。
function privateResponse(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
}

// 严格校验规范的无填充 Base64URL 字符串：检查字符集、解码后字节长度（支持精确或上限匹配）及重编码一致性，防止变体绕过。
function validBase64Url(value: unknown, maxBytes: number, exact = false): value is string {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes * 4 / 3) || !/^[A-Za-z0-9_-]+$/u.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length > 0 && (exact ? bytes.length === maxBytes : bytes.length <= maxBytes) && bytes.toString('base64url') === value;
}

// 解析挑战归属上下文：登录挑战不绑定用户；注册挑战强制绑定当前登录用户与 sessionId 防止跨会话绑定劫持。
function challengeOwner(event: H3Event, purpose: Purpose) {
  if (purpose === 'login') return { owner_user_id: null, owner_session_id: null };
  const auth = v2Auth(event);
  if (!auth.sessionId) return v2Unauthorized();
  return { owner_user_id: auth.userId, owner_session_id: auth.sessionId };
}

// 将凭证表行记录映射为对外安全摘要，剔除公钥坐标等底层加密材料。
function publicCredential(row: V2DbRecord): PasskeySummary {
  return { credential_id: v2String(row.CREDENTIAL_ID), label: v2String(row.LABEL),
    created_at: v2DateString(row.CREATED_AT) ?? '', last_used_at: v2DateString(row.LAST_USED_AT) ?? null };
}

// 事务执行辅助器：保证多步 SQL 成功提交、异常回滚。
async function inTransaction<T>(connection: Connection, action: () => Promise<T>): Promise<T> {
  try {
    const result = await action();
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

// 按最大字节限制解析验证请求体，核验 challenge_id、凭证 id/rawId 一致性及 public-key 类型结构。
async function requestCredential(event: H3Event) {
  const body = await readBoundedJsonObject(event, policy.maxPayloadBytes, 'Passkey 参数错误');
  const challenge = body.challenge_id;
  const candidate = body.credential;
  if (!validBase64Url(challenge, policy.challengeIdBytes, true) || !candidate ||
      typeof candidate !== 'object' || Array.isArray(candidate)) return v2BadRequest('Passkey 参数错误');
  const credential = candidate as Record<string, unknown>;
  if (!validBase64Url(credential.id, policy.maxCredentialIdBytes) || credential.id !== credential.rawId ||
      credential.type !== 'public-key' || !credential.response || typeof credential.response !== 'object') {
    return v2BadRequest('Passkey 参数错误');
  }
  return { challenge, credential: credential as unknown as CredentialResponse, label: body.label, remember: body.remember_me === true };
}

// 生成 Passkey 注册或登录的 WebAuthn 选项并持久化挑战：
// 注册流程会校验账号活跃并附带已有凭证列表（excludeCredentials）防重绑；写入前顺带清理已过期挑战。
export async function v2PasskeyOptions(event: H3Event, connection: Connection, purpose: Purpose) {
  privateResponse(event);
  const owner = challengeOwner(event, purpose);
  const rp = relyingParty();
  await requireFeatureSchema(connection, 'passkey-auth');
  let options;
  if (owner.owner_user_id !== null) {
    const user = await v2One(connection, sql.owner, { user_id: owner.owner_user_id });
    if (!user || !v2Boolean(user.IS_ACTIVE) || user.STATUS !== 'active') v2Forbidden('账号不可用');
    const credentialIds = (await v2Rows(connection, sql.credentialList, { user_id: owner.owner_user_id }))
      .map(row => v2String(row.CREDENTIAL_ID));
    options = await registrationOptions(rp, owner.owner_user_id, v2String(user.USERNAME), v2String(user.DISPLAY_NAME), credentialIds);
  } else options = await authenticationOptions(rp);

  const challengeId = randomBytes(policy.challengeIdBytes).toString('base64url');
  await inTransaction(connection, async () => {
    await v2Execute(connection, sql.challengePrune, {}, false);
    if (await v2Execute(connection, sql.challengeInsert, {
      challenge_id: challengeId, issuer, purpose, ...owner, challenge: options.challenge,
      engine_state: null, ttl_seconds: policy.ttlSeconds,
    }, false) !== 1) v2ServerError();
  });
  return v2Ok({ challenge_id: challengeId, options });
}

// 在事务内行锁校验并立即删除挑战记录，保证每个 challenge_id 严格单次有效，杜绝重放与并发竞争。
async function takeChallenge(connection: Connection, purpose: Purpose, owner: ReturnType<typeof challengeOwner>, id: string) {
  return inTransaction(connection, async () => {
    const row = await v2One(connection, sql.challengeLock, { ...owner, purpose, issuer, challenge_id: id });
    if (!row) return v2Unauthorized();
    if (await v2Execute(connection, sql.challengeDelete, { challenge_id: id }, false) !== 1) v2ServerError();
    return v2String(row.CHALLENGE);
  });
}

// 在锁定用户行的事务中持久化新注册的 Passkey 公钥信息，遇主键/唯一键冲突（ORA-00001）转为 409 冲突错误。
async function storeCredential(connection: Connection, userId: number, credential: CredentialKey, label: string) {
  try {
    return await inTransaction(connection, async () => {
      if (!await v2One(connection, sql.lockOwner, { user_id: userId })) v2Forbidden('账号不可用');
      if (await v2Execute(connection, sql.credentialInsert, {
        credential_id: credential.id, user_id: userId, public_x: credential.x, public_y: credential.y,
        sign_count: credential.counter, backup_eligible: Number(credential.backupEligible),
        backed_up: Number(credential.backedUp), label,
      }, false) !== 1) v2ServerError();
      const result = await v2One(connection, sql.credentialRead, { credential_id: credential.id });
      if (!result) return v2ServerError();
      return publicCredential(result);
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ORA-00001') v2Conflict('Passkey 已登记');
    throw error;
  }
}

// 校验登录断言并推进凭证签名计数器与备份状态，校验失败统一返回 401 以避免泄露凭证存在性。
async function authenticateCredential(connection: Connection, rp: ReturnType<typeof relyingParty>, challenge: string, value: AuthenticationResponseJSON) {
  return inTransaction(connection, async () => {
    const row = await v2One(connection, sql.credentialRead, { credential_id: value.id });
    if (!row) return v2Unauthorized();
    const userId = v2Number(row.USER_ID);
    const result = await verifyPasskeyAuthentication(rp, challenge, value, userId,
      { id: value.id, x: v2String(row.PUBLIC_X), y: v2String(row.PUBLIC_Y), counter: v2Number(row.SIGN_COUNT),
        backupEligible: v2Boolean(row.BACKUP_ELIGIBLE), backedUp: v2Boolean(row.BACKED_UP) });
    if (!result) return v2Unauthorized();
    if (await v2Execute(connection, sql.credentialUse, {
      credential_id: value.id, user_id: userId, sign_count: result.counter, backed_up: Number(result.backedUp),
    }, false) !== 1) v2ServerError();
    return userId;
  });
}

// Passkey 注册/登录验证主入口：先校验参数并原子消费挑战，再分别执行注册落库或断言登录签发会话。
export async function v2PasskeyVerify(event: H3Event, connection: Connection, purpose: Purpose):
  Promise<V2Response<V2LoginData | { credential: PasskeySummary }>> {
  privateResponse(event);
  const owner = challengeOwner(event, purpose);
  const rp = relyingParty();
  const request = await requestCredential(event);
  const label = typeof request.label === 'string' ? request.label.trim() || 'Passkey' : 'Passkey';
  // 按 Unicode 码点计数校验标签长度，防止多字节字符截断或超长注入。
  if (purpose === 'register' && (Array.from(label).length > policy.maxLabelChars ||
      (request.label !== undefined && typeof request.label !== 'string'))) v2BadRequest('Passkey 参数错误');
  await requireFeatureSchema(connection, 'passkey-auth');
  // 无论后续验签是否成功均先消费挑战，防止同一挑战被反复试探。
  const challenge = await takeChallenge(connection, purpose, owner, request.challenge);

  if (owner.owner_user_id !== null) {
    const credential = await verifyPasskeyRegistration(rp, challenge, request.credential as RegistrationResponseJSON);
    if (!credential) return v2Unauthorized();
    return v2Ok({ credential: await storeCredential(connection, owner.owner_user_id, credential, label) });
  }
  const userId = await authenticateCredential(connection, rp, challenge, request.credential as AuthenticationResponseJSON);
  return v2LoginAfterVerifiedCredential(event, connection, userId, request.remember);
}

// 查询当前登录用户已登记的全部 Passkey 凭证摘要。
export async function v2ListPasskeys(event: H3Event, connection: Connection) {
  privateResponse(event);
  const auth = v2Auth(event);
  await requireFeatureSchema(connection, 'passkey-auth');
  const rows = await v2Rows(connection, sql.credentialList, { user_id: auth.userId });
  return v2Ok({ credentials: rows.map(publicCredential) });
}

// 判断用户的密码哈希是否符合有效口令登录格式（区分第三方注册的不可登录占位符）。
export function hasPasswordLogin(hash: unknown): boolean {
  return typeof hash === 'string' && passwordHashFormat.test(hash);
}

// 检查用户是否绑定了 GitHub OAuth 登录；若当前库未安装 GitHub OAuth 表（ORA-00942）则安全视为未绑定。
async function hasGitHubLogin(connection: Connection, userId: number): Promise<boolean> {
  try { return !!await v2One(connection, githubPolicy.sql.linkForUser, { user_id: userId }); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ORA-00942') return false;
    throw error;
  }
}

// 删除当前用户的指定 Passkey：在用户行锁保护下校验至少保留一种登录方式（密码、GitHub 或其他 Passkey），防止账号锁死。
export async function v2DeletePasskey(event: H3Event, connection: Connection) {
  privateResponse(event);
  const auth = v2Auth(event);
  const credentialId = v2RouterParam(event, 'credential_id');
  if (!validBase64Url(credentialId, policy.maxCredentialIdBytes)) v2BadRequest('Passkey 参数错误');
  await requireFeatureSchema(connection, 'passkey-auth');
  const binds = { user_id: auth.userId };
  await inTransaction(connection, async () => {
    const owner = await v2One(connection, sql.lockOwner, binds);
    if (!owner) v2Forbidden('账号不可用');
    const credentials = await v2Rows(connection, sql.credentialList, binds);
    if (!credentials.some(row => row.CREDENTIAL_ID === credentialId)) v2NotFound('Passkey 不存在');
    // 若用户既无可用密码也无 GitHub 关联，且仅剩最后一把 Passkey，则拒绝删除返回 409。
    if (!hasPasswordLogin(owner.PASSWORD_HASH) && credentials.length <= 1 && !await hasGitHubLogin(connection, auth.userId)) {
      v2Conflict('请保留至少一种登录方式');
    }
    if (await v2Execute(connection, sql.credentialDelete, { ...binds, credential_id: credentialId }, false) !== 1) v2NotFound('Passkey 不存在');
  });
  return v2Ok(null);
}
