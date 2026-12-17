// PUT /api/v2/groups/:id/notification-preference
// 更新当前登录用户在指定群组的通知开关偏好（请求体字段 `is_enabled`）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2PutGroupNotificationPreference` 禁用缓存、校验成员资格与请求体并持久化。
import { v2PutGroupNotificationPreference } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2PutGroupNotificationPreference);
