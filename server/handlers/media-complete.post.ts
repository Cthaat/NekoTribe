// 媒体分片上传完成确认路由处理器（POST /api/v2/media/uploads/:upload_id/complete）。
// 职责：复用 `multipartHandler` 统一请求边界（私有禁缓存、登录鉴权、128 KiB 严格 JSON 解析、
// `media-multipart` Schema 门禁与 503 异常收口），委托 `completeUpload` 完成分片合并、校验与媒体资产落库。
import { multipartHandler } from '../services/v2/multipart';
import { completeUpload } from '../services/v2/multipart-complete';
export default multipartHandler(completeUpload,'media uploaded');
