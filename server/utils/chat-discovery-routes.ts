/**
 * 聊天发现、消息线程及通话历史接口的特性开关与路径匹配工具。
 * 供响应缓存豁免判定（`api-cache.ts`）、路由中间件及特性入口闸门复用，保持路径识别规则单一事实来源。
 */

/** 通话历史草案功能是否启用（默认开启，仅 `NEKO_NUXT_CALL_HISTORY_DRAFT=0` 关闭） */
export function callHistoryDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_CALL_HISTORY_DRAFT !== '0';
}

/** 匹配通话历史列表端点 `/api/v2/calls/history`（兼容可选尾部斜杠） */
export function isCallHistoryPath(path: string): boolean {
  return /^\/api\/v2\/calls\/history\/?$/.test(path);
}

/** 聊天消息搜索草案功能是否启用（默认开启，仅 `NEKO_NUXT_CHAT_SEARCH_DRAFT=0` 关闭） */
export function chatSearchDraftEnabled(): boolean {
  return process.env.NEKO_NUXT_CHAT_SEARCH_DRAFT !== '0';
}

/** 匹配聊天消息全文搜索端点 `/api/v2/chat/messages/search` */
export function isChatSearchPath(path: string): boolean {
  return /^\/api\/v2\/chat\/messages\/search\/?$/.test(path);
}

/** 匹配 B22 聊天频道、群聊及消息子路径（用于跳过响应缓存或应用频道策略） */
export function isB22ChannelPath(path: string): boolean {
  return /^\/api\/v2\/chat\/(?:channels|groups|messages)(?:\/|$)/.test(path);
}

/** 匹配频道内单条消息的子线程端点 `/api/v2/chat/channels/:channelId/messages/:messageId/thread` */
export function isChatThreadPath(path: string): boolean {
  return /^\/api\/v2\/chat\/channels\/[^/]+\/messages\/[^/]+\/thread\/?$/.test(path);
}
