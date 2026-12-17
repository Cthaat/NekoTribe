// GET /api/v2/groups/:id/notification-preference
// 读取当前登录用户在指定群组的通知开关偏好。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2GetGroupNotificationPreference` 禁用缓存并校验登录态、群组 ID 及成员资格。
import { v2GetGroupNotificationPreference } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2GetGroupNotificationPreference);
