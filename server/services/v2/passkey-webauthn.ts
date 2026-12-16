// WebAuthn 协议底层封装（基于 @simplewebauthn/server）：负责 Relying Party 配置校验、
// 确定性用户句柄编码、注册/登录参数构造，以及 ES256 (P-256) 公钥解码与断言防重放验签。
// 上游仅供 `passkey-auth.ts` 调用，配置缺失或非法时采取 fail-closed（返回 503）。
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { cose, decodeClientDataJSON, decodeCredentialPublicKey, isoCBOR } from '@simplewebauthn/server/helpers';
import policy from '../../../specifications/requirements/passkey-auth.json';
import { v2ServiceUnavailable } from '../../utils/auth-entry-errors';

// Relying Party 配置与持久化所需的 ES256 公钥坐标及备份状态模型。
interface RelyingParty {
  id: string;
  origins: string[];
}

export interface CredentialKey {
  id: string;
  x: string;
  y: string;
  counter: number;
  backupEligible: boolean;
  backedUp: boolean;
}

// 校验单个 WebAuthn Origin 合法性：支持 Android APK 签名哈希、规范 HTTPS 源及本地 http://localhost。
function validOrigin(origin: string): boolean {
  if (/^android:apk-key-hash:[A-Za-z0-9_-]{43}$/u.test(origin)) return true;
  const url = URL.parse(origin);
  return !!url && url.origin === origin && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && url.hostname === 'localhost'));
}

// 从环境变量加载并严格校验 WEBAUTHN_RP_ID（合法域名格式）与 WEBAUTHN_ORIGINS，配置不完整时以 503 拒绝服务。
export function relyingParty(): RelyingParty {
  const id = process.env.WEBAUTHN_RP_ID?.trim().toLowerCase() ?? '';
  const origins = (process.env.WEBAUTHN_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
  if (!id || id.length > 253 || !id.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
      !origins.length || !origins.every(validOrigin)) return v2ServiceUnavailable();
  return { id, origins };
}

// 将数字 userId 编码为固定长度的大端 64 位无符号整数句柄（右对齐补零），确保多端 Passkey 的 userHandle 完全一致。
export function userHandle(userId: number): Buffer<ArrayBuffer> {
  const bytes = Buffer.alloc(policy.userHandleBytes);
  bytes.writeBigUInt64BE(BigInt(userId), bytes.length - 8);
  return bytes;
}

// 构造 Passkey 注册选项：强制要求可发现凭证（residentKey）与用户验证，限定 ES256 算法并排除已登记凭证。
export function registrationOptions(rp: RelyingParty, userId: number, username: string, displayName: string, credentialIds: string[]) {
  return generateRegistrationOptions({
    rpName: 'NekoTribe', rpID: rp.id, userName: username, userDisplayName: displayName || username,
    userID: userHandle(userId), timeout: policy.timeoutMs, attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    supportedAlgorithmIDs: [policy.algorithm as -7],
    excludeCredentials: credentialIds.map(id => ({ id })),
  });
}

// 构造无用户名登录（Discoverable Credential）的 WebAuthn 认证选项，强制要求用户本地验证。
export function authenticationOptions(rp: RelyingParty) {
  return generateAuthenticationOptions({ rpID: rp.id, timeout: policy.timeoutMs, userVerification: 'required' });
}

const { COSEKEYS, COSEKTY, COSECRV, isCOSEPublicKeyEC2 } = cose;

// 验证 Passkey 注册响应并提取标准 ES256 (P-256) 公钥坐标与备份标记；拒绝跨源请求及任何非 P-256/非 32 字节坐标公钥。
export async function verifyPasskeyRegistration(rp: RelyingParty, challenge: string, value: RegistrationResponseJSON): Promise<CredentialKey | null> {
  try {
    // 禁止 iframe 等跨源上下文完成凭证注册，降低点击劫持风险。
    if (decodeClientDataJSON(value.response.clientDataJSON).crossOrigin === true) return null;
    const verification = await verifyRegistrationResponse({
      response: value, expectedChallenge: challenge, expectedOrigin: rp.origins, expectedRPID: rp.id,
      requireUserPresence: true, requireUserVerification: true, supportedAlgorithmIDs: [policy.algorithm as -7],
    });
    if (!verification.verified) return null;
    const info = verification.registrationInfo;
    const key = decodeCredentialPublicKey(info.credential.publicKey);
    // 仅接受 EC2 + ES256 + P-256 曲线且包含完整 32 字节 x/y 坐标的公钥。
    if (!isCOSEPublicKeyEC2(key) || key.get(COSEKEYS.alg) !== policy.algorithm || key.get(COSEKEYS.crv) !== COSECRV.P256) return null;
    const x = key.get(COSEKEYS.x);
    const y = key.get(COSEKEYS.y);
    if (x?.length !== 32 || y?.length !== 32) return null;
    return { id: info.credential.id, x: Buffer.from(x).toString('base64url'), y: Buffer.from(y).toString('base64url'),
      counter: info.credential.counter, backupEligible: info.credentialDeviceType === 'multiDevice', backedUp: info.credentialBackedUp };
  } catch { return null; }
}

// 验证 Passkey 登录断言：核对 userHandle 归属与非跨源上下文，由存储的 x/y 坐标重建 COSE 公钥验签，
// 并严格检查设备备份资格未漂移及签名计数器单调递增（防止克隆凭证重放）。
export async function verifyPasskeyAuthentication(rp: RelyingParty, challenge: string, value: AuthenticationResponseJSON,
  userId: number, credential: CredentialKey): Promise<{ counter: number; backedUp: boolean } | null> {
  try {
    // 强校验返回断言中的 userHandle 与数据库凭证所属用户一致，且非跨源请求。
    if (value.response.userHandle !== userHandle(userId).toString('base64url') ||
        decodeClientDataJSON(value.response.clientDataJSON).crossOrigin === true) return null;
    const x = Buffer.from(credential.x, 'base64url');
    const y = Buffer.from(credential.y, 'base64url');
    if (x.length !== 32 || y.length !== 32) return null;
    // 从持久化坐标按 COSE EC2 P-256 结构重新编码 CBOR 公钥供验签器使用。
    const key = new Map<number, number | Uint8Array<ArrayBuffer>>();
    key.set(COSEKEYS.kty, COSEKTY.EC2);
    key.set(COSEKEYS.alg, policy.algorithm as -7);
    key.set(COSEKEYS.crv, COSECRV.P256);
    key.set(COSEKEYS.x, x);
    key.set(COSEKEYS.y, y);
    const result = await verifyAuthenticationResponse({
      response: value, expectedChallenge: challenge, expectedOrigin: rp.origins, expectedRPID: rp.id,
      requireUserVerification: true,
      credential: { id: credential.id, publicKey: isoCBOR.encode(key), counter: credential.counter },
    });
    const info = result.authenticationInfo;
    // 防御克隆与状态篡改：backupEligible 不允许变更；除不支持计数器的全 0 场景外，newCounter 必须严格大于旧值。
    if (!result.verified || (info.credentialDeviceType === 'multiDevice') !== credential.backupEligible ||
        ((info.newCounter !== 0 || credential.counter !== 0) && info.newCounter <= credential.counter)) return null;
    return { counter: info.newCounter, backedUp: info.credentialBackedUp };
  } catch { return null; }
}
