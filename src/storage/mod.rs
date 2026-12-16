// 存储子系统模块入口，统一组织本地文件系统与 S3 兼容对象存储的访问层。
// 上游由媒体上传/私密读取路由（`crate::media`）及 HTTP 服务挂载调用，
// 下游负责路径与字节区间安全校验、MIME 类型判定、静态/流式读取及 S3 SigV4 协议交互。

/// 本地与 S3 统一的 HTTP 媒体读取路由、范围流式传输及防路径穿越打开逻辑。
pub mod local_http;
/// 存储键规范化、跨平台非法文件名/保留设备名拦截与 HTTP `Range` 解析策略。
pub mod local_policy;
/// 上传文件的扩展名、MIME 类型归类与白名单支持度判定逻辑。
pub mod media_type_selection;
/// 轻量级 S3 兼容对象存储客户端（含 AWS SigV4 签名、分片预签名与有界 XML 解析）。
pub mod s3;
