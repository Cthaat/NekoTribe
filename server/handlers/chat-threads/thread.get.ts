// 频道消息子线程（Thread）读取路由处理器（GET /api/v2/chat/channels/:channel_id/messages/:message_id/thread）。
// 职责：校验聊天线程草案开关、登录身份、频道/根消息正整数 ID 及分页参数，
// 在 `withChatDiscoveryConnection` 连接边界内读取线程回复；线程不存在或无权访问时统一返回 404 防探测。
import { defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { chatDiscoveryId, withChatDiscoveryConnection } from '~/server/services/v2/chat-discovery-read';
import { chatThreadPage, v2ReadChatThread } from '~/server/services/v2/chat-thread-read';
import { v2Auth, v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 环境变量显式关闭聊天线程草案时直接返回 404
  if (process.env.NEKO_NUXT_CHAT_THREADS_DRAFT === '0') v2NotFound('话题不存在');
  const { userId } = v2Auth(event);
  // 严格校验频道 ID 与根消息 ID（拒绝前导零、非数字及超安全整数）后再解析分页游标
  const channelId = chatDiscoveryId(getRouterParam(event, 'channel_id'));
  const rootId = chatDiscoveryId(getRouterParam(event, 'message_id'));
  const page = chatThreadPage(event);
  const result = await withChatDiscoveryConnection(
    event, connection => v2ReadChatThread(connection, userId, channelId, rootId, page)
  );
  // 服务层返回 null 表示根消息不存在、不属于该频道或调用者无频道查看权，统一伪装为 404
  if (!result) v2NotFound('话题不存在');
  return result;
});
