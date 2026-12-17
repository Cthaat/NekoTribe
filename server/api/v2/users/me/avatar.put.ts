// PUT /api/v2/users/me/avatar 路由入口：通过 `multipart/form-data` 上传并更新当前登录用户的头像。
// 经 `defineV2Handler` 托管连接后委托 `v2UpdateAvatar`（默认首选 `file` 字段并兼容 `avatar` 字段，落库失败时补偿清理对象存储）。
import { v2UpdateAvatar } from '~/server/services/v2/user-avatar';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2UpdateAvatar);
