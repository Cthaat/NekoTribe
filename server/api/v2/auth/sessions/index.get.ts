// GET /api/v2/auth/sessions 获取当前用户所有活跃登录会话列表接口：
// 经 `defineV2Handler` 托管 Oracle 连接、请求日志与响应封装，
// 鉴权与会话记录查询逻辑委托至 `v2ListSessions`。

import { v2ListSessions } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2ListSessions);
