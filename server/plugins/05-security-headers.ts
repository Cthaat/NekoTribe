// Nitro 全局 HTTP 安全响应头注入插件（前缀 05-）。
// 在 beforeResponse 阶段统一设置防 MIME 嗅探、防点击劫持、Referrer 策略、最小权限 Permissions-Policy，
// 并在启用安全 Cookie（HTTPS 部署）时附加 HSTS 响应头。
import { getRequestURL, getResponseHeader, getResponseStatus, setResponseHeader } from 'h3';
import { isChatPath } from '#shared/utils/chat-document';

export default defineNitroPlugin(nitroApp => {
  nitroApp.hooks.hook('beforeResponse', event => {
    // 仅对正常返回（200）的 Nuxt SSR 聊天 HTML 文档按同源放开摄像头与麦克风权限，以支撑 WebRTC 音视频通话；
    // 其他所有 API、错误页和非聊天页面一律禁用媒体与定位权限。
    const chatDocument = isChatPath(getRequestURL(event).pathname) &&
      getResponseStatus(event) === 200 && getResponseHeader(event, 'x-powered-by') === 'Nuxt' &&
      /^text\/html(?:;|$)/i.test(String(getResponseHeader(event, 'content-type')));
    setResponseHeader(
      event,
      'X-Content-Type-Options',
      'nosniff'
    );
    setResponseHeader(event, 'X-Frame-Options', 'DENY');
    setResponseHeader(
      event,
      'Referrer-Policy',
      'same-origin'
    );
    setResponseHeader(
      event,
      'Permissions-Policy',
      chatDocument ? 'camera=(self), microphone=(self), geolocation=()' : 'camera=(), microphone=(), geolocation=()'
    );

    // 仅在显式声明 HTTPS 环境（COOKIE_SECURE=true）时下发 HSTS，避免污染本地 HTTP 开发环境。
    if (process.env.COOKIE_SECURE === 'true') {
      setResponseHeader(
        event,
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains'
      );
    }
  });
});
