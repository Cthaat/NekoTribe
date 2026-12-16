// WebAuthn Passkey（通行密钥）登录与管理客户端：封装浏览器能力检测、无密码登录挑战、
// 账号绑定新密钥、已绑定密钥清单及解绑，并在认证流程中配合认证队列防止并发身份竞争。
import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnAbortService } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import type { V2LoginData } from '@/types/v2';
import { authQueueFor } from '@/services/auth-request-queue';
import { authMutation } from './auth-mutation';
import { v2RequestData } from './client';

// 账号设置页展示的单个已注册通行密钥摘要
export interface PasskeySummary {
  credential_id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

// 后端下发的 WebAuthn 挑战 ID 与标准 PublicKeyCredential 选项
interface PasskeyOptions<T> {
  challenge_id: string;
  options: T;
}

const authPath = '/api/v2/auth/passkeys';
const managePath = '/api/v2/users/me/passkeys';

// 判断当前运行环境是否处于安全上下文（HTTPS/localhost）且浏览器支持 WebAuthn
export function supportsPasskeys(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && browserSupportsWebAuthn();
}

// 统一识别用户主动取消生物识别弹窗或被新流程中止导致的异常，供上层静默忽略而非误报系统错误
export function passkeyCancelled(error: unknown): boolean {
  return error instanceof Error && ['NotAllowedError', 'AbortError'].includes(error.name) ||
    (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ERROR_CEREMONY_ABORTED');
}

function requireCurrent(condition: boolean) {
  if (!condition) throw new DOMException('Passkey action superseded', 'AbortError');
}

// 主动中止浏览器正在等待中的 WebAuthn 认证/注册弹窗
export function cancelPasskeyPrompt() {
  WebAuthnAbortService.cancelCeremony();
}

// 执行 Passkey 无密码登录：按身份切换入队，并在“获取挑战 -> 唤起验证器 -> 提交验签”每一步校验操作有效性及身份修订号
export function authenticatePasskey(rememberMe: boolean, active: () => boolean): Promise<V2LoginData> {
  const app = useNuxtApp();
  const identity = authQueueFor(app);
  const pending = authMutation(async () => {
    requireCurrent(active() && identity.revision === revision);
    const begin = await app.runWithContext(() => v2RequestData<PasskeyOptions<PublicKeyCredentialRequestOptionsJSON>>(
      `${authPath}/authentication/options`, { method: 'POST' },
    ));
    requireCurrent(active() && identity.revision === revision);
    const credential = await startAuthentication({ optionsJSON: begin.options });
    requireCurrent(active() && identity.revision === revision);
    const body = { challenge_id: begin.challenge_id, credential, remember_me: rememberMe };
    return app.runWithContext(() => v2RequestData<V2LoginData, typeof body>(
      `${authPath}/authentication/verification`, { method: 'POST', body },
    ));
  }, true);
  // authMutation 同步递增身份修订号后记录基准 revision，用于检测等待弹窗期间是否发生其他认证切换
  const revision = identity.revision;
  return pending;
}

// 为当前已登录账号注册新的通行密钥：校验交互未过期，并在服务端落库后核对返回的 credential_id 与本地凭证一致
export async function registerPasskey(label: string, current: () => boolean): Promise<PasskeySummary> {
  const app = useNuxtApp();
  requireCurrent(current());
  const begin = await v2RequestData<PasskeyOptions<PublicKeyCredentialCreationOptionsJSON>>(
    `${authPath}/registration/options`, { method: 'POST' },
  );
  requireCurrent(current());
  const credential = await startRegistration({ optionsJSON: begin.options });
  requireCurrent(current());
  const body = { challenge_id: begin.challenge_id, credential, ...(label ? { label } : {}) };
  const result = await app.runWithContext(() => v2RequestData<{ credential: PasskeySummary }, typeof body>(
    `${authPath}/registration/verification`, { method: 'POST', body },
  ));
  if (result?.credential?.credential_id !== credential.id) throw new Error('Unconfirmed Passkey registration');
  return result.credential;
}

// 获取当前账号下所有已绑定的通行密钥列表并校验每项元数据字段类型
export async function listPasskeys(): Promise<PasskeySummary[]> {
  const result = await v2RequestData<{ credentials: PasskeySummary[] }>(managePath);
  if (!Array.isArray(result?.credentials) || result.credentials.some(row =>
    typeof row?.credential_id !== 'string' || typeof row.label !== 'string' || typeof row.created_at !== 'string' ||
    (row.last_used_at !== null && typeof row.last_used_at !== 'string'))) throw new Error('Invalid Passkey list');
  return result.credentials;
}

// 删除指定凭证 ID 对应的通行密钥，并断言服务端返回空回执
export async function deletePasskey(id: string): Promise<void> {
  const response = await v2RequestData<null>(`${managePath}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (response !== null) throw new Error('Unconfirmed Passkey removal');
}
