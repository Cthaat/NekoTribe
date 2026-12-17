/**
 * B1.3 媒体分片上传与持久化删除意图（media-multipart）Oracle Schema 目录同步与校验入口。
 * 委托 vnext-schema-catalog.mjs 对照 6 个预期迁移步骤（revision 2）执行 --write 或 --check。
 */
import {syncSchemaCatalog} from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'media-multipart', revision: 2, expectedSteps: 6,
  scope: 'B1.3 nullable media metadata and owner-bound multipart completion sessions and durable media deletion intents. Request readiness is read-only.'
});
