// 全局搜索 Nitro 启动插件（当启用 `NEKO_NUXT_SEARCH_DRAFT` 构建时由 `nuxt.config.ts` 注册）。
// 职责：启动阶段解析游标 HMAC 签名密钥，并在 Nitro `request` 钩子中仅针对 `searchDraftRoutes` 声明的路径/方法
// 通过 WeakMap（`bindSearchRequest`）隐式绑定密钥，防止密钥泄露至 `event.context`、日志或内部子请求；
// 未绑定密钥时，搜索路由入口（`searchEntry`）会自动返回 404 使其保持不可用状态。
import { defineNitroPlugin } from '#imports';
import { searchDraftRoutes } from '../../../config/search-draft';
import { bindSearchRequest } from '../../utils/global-search-context';
import { loadCursorKey } from '../../services/v2/global-search/protocol';

/**
 * Resolves the HMAC cursor key for global search startup.
 * Returns null when global search is disabled or left unconfigured without an explicit override.
 */
export function resolveStartupCursorKey(env: Record<string, string | undefined>): Buffer | null {
  const draft = env.NEKO_NUXT_SEARCH_DRAFT;
  // 显式关闭全局搜索草案时直接返回 null，不加载密钥也不挂载请求钩子
  if (draft === '0' || draft === 'false') return null;
  // 未配置游标密钥且未显式强制启用（`1`/`true`）时静默降级为未就绪，避免阻断正常启动
  if (!env.SEARCH_CURSOR_KEY_B64URL && draft !== '1' && draft !== 'true') {
    return null;
  }
  return loadCursorKey(env.SEARCH_CURSOR_KEY_B64URL);
}

// 注册全局搜索请求预处理插件：按启动期解析的密钥为命中的搜索草案路由注入隐式签名上下文
export default defineNitroPlugin(app => {
  const key = resolveStartupCursorKey(process.env);
  if (!key) {
    const draft = process.env.NEKO_NUXT_SEARCH_DRAFT;
    // 非主动禁用场景下打印告警，提醒运维配置 SEARCH_CURSOR_KEY_B64URL 后搜索端点才会生效
    if (draft !== '0' && draft !== 'false') {
      console.warn('[global-search] SEARCH_CURSOR_KEY_B64URL not set; global search routes stay unavailable until configured.');
    }
    return;
  }
  app.hooks.hook('request', event => {
    // 剥离查询串并归一化尾部斜杠，严格比对路由表中的路径与 HTTP 方法后才绑定密钥
    const path = (event.node.req.url ?? '').split('?',1)[0]?.replace(/\/+$/, '');
    if (searchDraftRoutes.some(op => op.route === path && op.method === event.method.toLowerCase())) {
      bindSearchRequest(event, key);
    }
  });
});
