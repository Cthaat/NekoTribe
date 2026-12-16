// API v2 前置准入限流中间件入口（前缀 01- 保证按字典序在 00-cors.ts 之后、auth.ts 之前执行）。
// 直接转导出 rate-limit.ts 中的 v2Admission 处理器，避免未授权高频流量穿透到会话数据库校验层。
export { v2Admission as default } from './rate-limit';
