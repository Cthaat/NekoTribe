// WebRTC 音视频通话基础配置客户端：提供通话模式定义与 ICE（STUN/TURN）服务器配置拉取校验。
import { v2RequestData } from './client';

// 实时通话媒体模式：纯语音或音视频
export type CallMode = 'voice' | 'video';

// 获取用于建立 RTCPeerConnection 的 STUN/TURN 服务器列表，并校验每项至少包含一个非空字符串地址
export async function v2GetCallIceServers(): Promise<RTCIceServer[]> {
  const data = await v2RequestData<{ice_servers: RTCIceServer[]; expires_at: string | null}>('/api/v2/calls/ice-servers');
  if (!Array.isArray(data?.ice_servers) || !data.ice_servers.every(server =>
    Array.isArray(server?.urls) && server.urls.length > 0 && server.urls.every(url => typeof url === 'string' && url.length > 0))) {
    throw new Error('Invalid ICE server configuration');
  }
  return data.ice_servers;
}
