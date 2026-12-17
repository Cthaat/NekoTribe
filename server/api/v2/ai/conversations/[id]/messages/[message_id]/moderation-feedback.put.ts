// PUT /api/v2/ai/conversations/:id/messages/:message_id/moderation-feedback 审核建议反馈提交接口：
// 禁止缓存并经 `safeV2Action` 清洗错误；校验登录态及会话/消息 ID 格式，读取受限请求体评分，
// 手动获取并释放 Oracle 连接写入反馈（连接获取或关闭失败统一经 `feedbackUnavailable` 降级为 503）。

import { defineEventHandler, setResponseHeader } from 'h3';
import { v2Auth, v2BadRequest, v2Connection, v2NotFound, v2Ok, v2RouterParam } from '~/server/utils/v2';
import { saveModerationFeedback, validId } from '~/server/services/ai/conversation-store';
import { feedbackUnavailable, parseModerationFeedback } from '~/server/services/ai/moderation-feedback';
import { readBoundedAiBody } from '~/server/services/ai/knowledge-search-body';
import { safeV2Action } from '~/server/utils/auth-entry-errors';

/** 保存审核员对指定 AI 审核建议消息的反馈评分。 */
export default defineEventHandler(event => {
  setResponseHeader(event,'Cache-Control','private, no-store');
  return safeV2Action(async () => {
    v2Auth(event);
    const id = v2RouterParam(event,'id');
    const messageId = v2RouterParam(event,'message_id');
    // 提前拒绝非法的会话或消息标识，避免无效数据库访问并统一返回 404
    if (!validId(id) || !validId(messageId)) v2NotFound('会话不存在');
    const body = await readBoundedAiBody(event.node.req).catch(() => v2BadRequest('审核反馈参数错误'));
    const rating = parseModerationFeedback(body);
    // 手动托管连接生命周期，并将连接异常收敛为服务不可用而非 500
    const connection = await v2Connection(event).catch(feedbackUnavailable);
    try {
      return v2Ok(await saveModerationFeedback(event, connection, id, messageId, rating));
    } finally {
      await connection.close().catch(feedbackUnavailable);
    }
  });
});
