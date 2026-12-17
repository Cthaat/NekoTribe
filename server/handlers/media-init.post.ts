// 媒体分片上传初始化路由处理器（POST /api/v2/media/uploads/init）。
// 职责：复用 `multipartHandler` 统一请求边界（私有禁缓存、登录鉴权、128 KiB 严格 JSON 解析、
// `media-multipart` Schema 门禁与 503 异常收口），委托 `initUpload` 返回本地直传回退端点或 S3 预签名分片上传计划。
import { initUpload, multipartHandler } from '../services/v2/multipart';
export default multipartHandler(initUpload,'upload initialized');
