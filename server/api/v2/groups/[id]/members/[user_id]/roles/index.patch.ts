// PATCH /api/v2/groups/:id/members/:user_id/roles
// 群组成员角色变更接口的复数路径兼容别名，直接复用 `../role.patch` 处理器以确保鉴权、校验与写事务语义完全一致。
export { default } from '../role.patch';
