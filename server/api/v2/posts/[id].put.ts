// PUT /api/v2/posts/:id
// 帖子更新接口的 PUT 方法兼容别名，直接复用 `./[id].patch` 处理器以确保鉴权、参数校验、修订快照与事务语义完全一致。
export { default } from './[id].patch';
