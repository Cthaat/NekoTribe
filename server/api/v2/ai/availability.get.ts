// GET /api/v2/ai/availability AI 功能与模型可用性查询接口：
// 先经 `privateAiHandler(readAIAvailability)` 完成鉴权、禁用缓存、数据库配置读取与安全错误清洗，
// 再动态聚合推理引擎状态、用户个人写作模型覆盖状态及可用技能摘要。

import { defineEventHandler, isError } from 'h3';
import { readAIAvailability, readInferenceAvailability, unavailableAIConfiguration } from '~/server/services/ai/availability';
import { privateAiHandler } from '~/server/services/ai/private-http';
import { summarizeAISkills } from '~/server/services/ai/skill-selection';
import { personalWritingAvailability } from '~/server/services/ai/user-provider';

/** 底层受保护路由：负责鉴权、Oracle 连接托管、禁止缓存及读取基础 AI 开关配置。 */
const route = privateAiHandler(readAIAvailability);

/** 聚合全局 AI 配置、实时推理状态、个人写作提供商配置与技能摘要。 */
export default defineEventHandler(async event => {
  try {
    const result = await route(event);
    // 缺失基础配置数据时按 AI 配置不可用处理，避免后续状态探测读空
    if (!result.data) throw unavailableAIConfiguration();
    const modelStatus = await readInferenceAvailability(result.data);
    // 仅在写作能力开启时探测当前用户的个人模型提供商，避免多余查询
    const personal = result.data.writing ? await personalWritingAvailability(event) : null;
    return {
      ...result,
      // 个人写作模型配置优先覆盖全局写作推理状态，并附带前端展示用技能摘要
      data: { ...result.data, ...modelStatus, inference: {...modelStatus.inference, writing:personal ?? modelStatus.inference.writing},
        skills: summarizeAISkills(result.data) }
    };
  } catch (error) {
    // This read-only endpoint treats connection acquisition/close failures as
    // unavailable configuration. Other v2 routes keep their existing semantics.
    if (isError(error) && error.statusCode === 500) throw unavailableAIConfiguration();
    throw error;
  }
});
