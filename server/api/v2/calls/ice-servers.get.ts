// GET /api/v2/calls/ice-servers 获取 WebRTC 通话 ICE（STUN/TURN）服务器配置接口：
// 直接注册 H3 事件处理器委托至 `v2CallIceServers`（不经过 `defineV2Handler` 以避免无 DB 操作占用 Oracle 连接），
// 由下游完成登录鉴权、动态 TURN 短期凭证生成与响应头控制。

import { defineEventHandler } from 'h3';
import { v2CallIceServers } from '~/server/services/v2/webrtc-calls';

export default defineEventHandler(v2CallIceServers);
