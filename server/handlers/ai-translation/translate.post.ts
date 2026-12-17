// B23 草案期 AI 文本翻译路由处理器（POST /api/v2/ai/translate）。
// 职责：强制响应禁缓存、校验翻译特性开关并委托 `translateText` 执行文本翻译推理，
// 所有异常通过 `sendB23Error` 按 B23 路径契约归一化返回。
import { defineEventHandler, setResponseHeader } from 'h3';
import { translateText } from '~/server/services/ai/translation';
import { sendB23Error } from '~/server/utils/b23-http';
import { translationDraftEnabled, translationDraftPath } from '~/server/utils/translation-draft';
import { v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(async event => {
  // 翻译结果可能包含用户私有文本且消耗个人配额，禁止共享或本地缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  try {
    // 特性关闭时抛出 404，隐藏未开放的翻译草案接口
    if (!translationDraftEnabled()) v2NotFound();
    return await translateText(event);
  } catch (error) {
    return sendB23Error(event, translationDraftPath, error);
  }
});
