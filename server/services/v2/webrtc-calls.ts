// 本文件负责生成并下发 WebRTC 音视频通话所需的 STUN/TURN ICE 服务器配置与临时 TURN 认证凭证。
// 核心流程：校验环境变量中的 STUN/TURN URL 列表 -> 若配置 TURN 则基于共享密钥按 coturn REST 协议签发短时效 HMAC-SHA1 凭证。
// 环境变量键名与凭证 TTL 定义源自 specifications/requirements/webrtc-calls.json。

import { createHmac } from 'node:crypto';
import { setResponseHeader, type H3Event } from 'h3';
import settings from '../../../specifications/requirements/webrtc-calls.json';
import { v2Auth, v2Ok, v2Throw } from '~/server/utils/v2';

/**
 * 解析并严格校验逗号分隔的 STUN 或 TURN 地址列表（去重后最多 8 条）。
 * 核验协议头（stun/stuns 或 turn/turns 及可选 udp/tcp transport）、主机名/IPv6 与端口范围（1~65535）；
 * 任一项配置非法均直接抛出 503，避免将损坏的 ICE 配置下发给客户端。
 */
function configuredUrls(raw: string | undefined, kind: 'stun' | 'turn') {
  const urls = [...new Set((raw ?? '').split(',').map(item => item.trim()).filter(Boolean))];
  const scheme = kind === 'stun' ? /^stuns?:([^?]+)$/ : /^turns?:([^?]+)(?:\?transport=(?:udp|tcp))?$/;
  const host = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.?|\[[0-9A-Fa-f:.]+\])(?::(\d+))?$/;
  const valid = (url: string) => {
    const authority = scheme.exec(url)?.[1];
    const parts = authority && host.exec(authority);
    if (!parts || parts[1] && (Number(parts[1]) < 1 || Number(parts[1]) > 65_535)) return false;
    // 借用标准 URL 解析器二次确认主机名/IPv6 语法有效
    try { return !!new URL(`http://${authority}`).hostname; }
    catch { return false; }
  };
  if (urls.length > 8 || !urls.every(valid)) v2Throw(503, '通话配置暂不可用');
  return urls;
}

/**
 * 为指定用户构建 ICE 服务器配置列表与 TURN 临时凭证过期时间。
 * 当未配置 TURN 时返回纯 STUN 列表且 `expires_at` 为 `null`；配置了 TURN 但缺少共享密钥时报错 503。
 */
export function callIceConfiguration(userId: number, env: NodeJS.ProcessEnv = process.env, now = Date.now()) {
  const stun = configuredUrls(env[settings.environment.stun_urls], 'stun');
  const turn = configuredUrls(env[settings.environment.turn_urls], 'turn');
  const secret = env[settings.environment.turn_shared_secret];
  const iceServers: { urls: string[]; username?: string; credential?: string }[] = stun.length ? [{urls:stun}] : [];
  if (!turn.length) return {ice_servers:iceServers,expires_at:null};
  if (!secret?.trim()) v2Throw(503, '通话配置暂不可用');
  // 按 TURN REST 规范生成 `<unix_expiry>:<userId>` 用户名并用 HMAC-SHA1(secret) 签名作为临时口令
  const expires = Math.floor(now / 1000) + settings.turn_ttl_seconds;
  const username = `${expires}:${userId}`;
  const credential = createHmac('sha1', secret).update(username, 'utf8').digest('base64');
  iceServers.push({urls:turn,username,credential});
  return {ice_servers:iceServers,expires_at:new Date(expires * 1000).toISOString().replace('.000Z','Z')};
}

/** WebRTC ICE 配置获取 HTTP 处理器：鉴权后返回限时凭证并禁用缓存。 */
export function v2CallIceServers(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2Ok(callIceConfiguration(v2Auth(event).userId));
}
