// HEAD /api/v2/media/:id/content
// 私有媒体元信息探测路由，直接复用 `./content.get` 处理器；下游依据 `event.method === 'HEAD'` 仅下发鉴权后的长度、范围与安全响应头。
export { default } from './content.get';
