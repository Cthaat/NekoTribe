// PATCH /api/v2/media/:id
// 更新当前登录用户所拥有未关联图片的替代文本（请求体字段 `alt_text`）。
// 通过 `privateAiHandler` 统一设置 `Cache-Control: private, no-store`、包裹 `safeAuthEntry` 白名单错误清洗并托管数据库连接，委托 `updateMediaAltText` 在行锁下更新。
import { updateMediaAltText } from '~/server/services/ai/vision-media';
import { privateAiHandler } from '~/server/services/ai/private-http';

export default privateAiHandler(updateMediaAltText);
