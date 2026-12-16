/**
 * 聊天文档环境标记组合式函数（app/composables/useChatDocument.ts）
 * 职责：在初始文档加载时依据请求路径记录当前 HTML 文档是否出自聊天路由（用于判断
 * 响应头 `Permissions-Policy` 是否已放行音视频设备权限），并通过 `useState` 跨水合持久化。
 */
import { isChatPath } from '#shared/utils/chat-document';

/** 返回当前浏览器文档是否以聊天页面作为首屏入口的响应式布尔状态 */
export function useChatDocument() {
  // A client-side route change keeps the original HTML document's Permissions-Policy.
  return useState('chat-document', () => isChatPath(useRequestURL().pathname));
}
