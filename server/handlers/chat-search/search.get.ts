// 聊天消息全局搜索路由处理器（GET /api/v2/chat/messages/search）。
// 职责：强制私有禁缓存并校验聊天搜索草案开关、登录身份及搜索过滤参数，
// 通过 `withChatDiscoveryConnection` 托管 Oracle 连接并委托 `v2SearchChatMessages` 在当前用户可见会话范围内检索消息。
import { defineEventHandler, setResponseHeader } from 'h3';
import { withChatDiscoveryConnection } from '~/server/services/v2/chat-discovery-read';
import { chatGlobalSearchQuery, v2SearchChatMessages } from '~/server/services/v2/chat-global-search';
import { chatSearchDraftEnabled } from '~/server/utils/chat-discovery-routes';
import { v2Auth, v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(event => {
  // 搜索命中结果依赖用户私聊与群频道成员权限，禁止共享与本地缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (!chatSearchDraftEnabled()) v2NotFound('资源不存在');
  const { userId } = v2Auth(event);
  // 先校验关键词、范围与游标参数合法性，再获取数据库连接执行检索
  const query = chatGlobalSearchQuery(event);
  return withChatDiscoveryConnection(event, connection => v2SearchChatMessages(connection, userId, query));
});
