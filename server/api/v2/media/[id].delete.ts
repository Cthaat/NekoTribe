// DELETE /api/v2/media/:id
// 删除当前登录用户归属的指定媒体资产及底层存储对象。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2RouterNumber` 解析路径参数 `id` 并委托 `v2DeleteMedia` 完成鉴权、归属校验与清理。
import { v2DeleteMedia } from '~/server/services/v2/media';
import { defineV2Handler, v2RouterNumber } from '~/server/utils/v2';

export default defineV2Handler((event, connection) =>
  v2DeleteMedia(event, connection, v2RouterNumber(event, 'id'))
);
