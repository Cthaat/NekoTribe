/**
 * 聊天文档安全上下文边界切换中间件（全局生效，仅客户端执行）。
 *
 * 职责与核心流程：
 * - 聊天路径与非聊天路径在服务端下发的文档响应头/媒体权限策略不同（如音视频通话权限隔离）；
 * - 当客户端 SPA 导航跨越聊天区与普通区边界时，强制走同源整页跳转（`external: true`）以重建文档上下文；
 * - 若当前处于聊天文档且存在活跃的 WebRTC 通话，则放行 SPA 导航以避免整页刷新中断正在进行的通话。
 */
import { isChatPath } from '#shared/utils/chat-document';

export default defineNuxtRouteMiddleware(to => {
  // 当前已加载 HTML 文档是否具备聊天/通话文档标记
  const documentAllowsCalls = useChatDocument().value;
  // SSR 阶段或目标路径与当前文档边界一致时无需硬刷新，直接放行 SPA 路由
  if (import.meta.server || documentAllowsCalls === isChatPath(to.path)) return;
  // 正在进行 WebRTC 通话且处于允许通话的文档内时，暂缓硬跳转以维持通话连接不断开
  if (documentAllowsCalls && useWebRtcCalls().call.value) return;
  // 基于当前源解析目标绝对地址，并拦截任何跨源目标防止开放重定向
  const target = new URL(useRouter().resolve(to.fullPath).href, location.origin);
  if (target.origin !== location.origin) return abortNavigation();
  // 跨边界执行外部导航触发浏览器重新请求文档，应用目标区域的响应头策略
  return navigateTo(target.href, { external: true });
});
