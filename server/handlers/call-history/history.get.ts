// 通话历史查询路由处理器（GET /api/v2/calls/history）。
// 职责：禁止缓存私有通话记录，校验草案开关、登录身份与查询分页参数后，
// 经 `withChatDiscoveryConnection` 托管数据库连接并委托 `v2ReadCallHistory` 读取当前用户的通话记录。
import { defineEventHandler, setResponseHeader } from 'h3';
import { callHistoryQuery, v2ReadCallHistory } from '~/server/services/v2/call-history-read';
import { withChatDiscoveryConnection } from '~/server/services/v2/chat-discovery-read';
import { callHistoryDraftEnabled } from '~/server/utils/chat-discovery-routes';
import { v2Auth, v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(event => {
  // 通话历史属个人敏感数据，强制禁止任何代理或客户端持久化缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 特性关闭时以 404 隐藏草案路由
  if (!callHistoryDraftEnabled()) v2NotFound('资源不存在');
  const { userId } = v2Auth(event);
  // 在申请数据库连接前先完成查询参数校验，避免非法请求占用连接池资源
  const query = callHistoryQuery(event);
  return withChatDiscoveryConnection(event, connection => v2ReadCallHistory(connection, userId, query));
});
