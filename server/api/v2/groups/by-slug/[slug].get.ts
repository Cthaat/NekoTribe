// GET /api/v2/groups/by-slug/:slug
// 按唯一短链标识 `slug` 获取群组详情。
// 路由层禁止响应缓存并对路径参数 `slug` 执行 URL 解码校验，再委托 `v2GetGroupBySlug` 校验登录态与群组可见性。
import { v2GetGroupBySlug } from '~/server/services/v2/groups';
import { setResponseHeader } from 'h3';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  // 群组详情包含当前用户的成员身份与隐私访问结果，禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 对路径参数 slug 执行百分比解码，拒绝格式损坏的转义序列
  const raw = v2RouterParam(event, 'slug');
  let slug: string;
  try { slug = decodeURIComponent(raw); }
  catch { v2BadRequest('slug 参数错误'); }
  return v2GetGroupBySlug(event, connection, slug);
});
