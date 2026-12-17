/**
 * 知识库文本嵌入调用与向量探针校验模块。
 * 屏蔽 Ollama（/api/embed）与 OpenAI 兼容（/embeddings）接口协议差异，
 * 并基于 float32 精度有效性检查与余弦方向比对防止构建与检索期出现嵌入模型静默漂移。
 */
import { credential, embeddingBatch } from './config.mjs';
import { requestJson } from './http.mjs';

/** 校验向量维度匹配、各分量在 float32 范围内有限且非全零向量（避免余弦相似度除零）。 */
export function validVector(vector, dimensions) {
  return Array.isArray(vector) && vector.length === dimensions &&
    vector.every(number => typeof number === 'number' && Number.isFinite(Math.fround(number))) &&
    vector.some(number => Math.fround(number) !== 0);
}

/** 以单精度浮点计算预期与实际探针向量的余弦相似度，低于 0.999999 时判定嵌入模型版本漂移并抛错。 */
export function assertMatchingProbe(profile, expected, actual) {
  const dimensions = profile.dimensions;
  if (!validVector(expected, dimensions) || !validVector(actual, dimensions)) {
    throw Error('EMBEDDING_REVISION_MISMATCH');
  }
  let dot = 0, expectedSquared = 0, actualSquared = 0;
  for (let i = 0; i < dimensions; i++) {
    const a = Math.fround(expected[i]), b = Math.fround(actual[i]);
    dot += a * b;
    expectedSquared += a * a;
    actualSquared += b * b;
  }
  // Cosine collections store unit vectors. Compare direction to allow that
  // normalization and small floating-point differences from the provider.
  const similarity = dot / (Math.sqrt(expectedSquared) * Math.sqrt(actualSquared));
  if (!Number.isFinite(similarity) || similarity < 0.999999) {
    throw Error('EMBEDDING_REVISION_MISMATCH');
  }
}

/**
 * 批量调用嵌入模型将输入文本转换为定长向量数组。
 * 前置校验批大小、非空合法 UTF-16 与单条 3KB 上限；收到响应后校验模型名称、
 * OpenAI data[].index 唯一无缺口回填，以及每条向量的维度与数值合法性。
 */
export async function embed(profile, texts, {signal, timeout=20000, apiKey=profile.keyEnv ? process.env[profile.keyEnv] : undefined} = {}) {
  if (!Array.isArray(texts) || texts.length < 1 || texts.length > embeddingBatch ||
      texts.some(text => typeof text !== 'string' || !text.trim() || !text.isWellFormed() || Buffer.byteLength(text) > 3072)) throw Error('INVALID_EMBEDDING_INPUT');
  const ollama = profile.adapter === 'ollama';
  const headers = profile.keyEnv ? {authorization:`Bearer ${credential(apiKey)}`} : undefined;
  const response = await requestJson(`${profile.baseUrl}${ollama ? '/api/embed' : '/embeddings'}`, {
    method:'POST', headers, signal, timeout, limit:2 * 1024 * 1024,
    body:{model:profile.model,input:texts,...(ollama ? {truncate:false} : {encoding_format:'float'})},
  });
  if (response?.model !== profile.model) throw Error('EMBEDDING_MODEL_MISMATCH');
  const vectors = ollama ? response?.embeddings : new Array(texts.length);
  // OpenAI 兼容响应不保证 data 按原顺序排列，按 index 校验唯一性后回填至对应槽位
  if (!ollama) {
    if (!Array.isArray(response?.data) || response.data.length !== texts.length) throw Error('INVALID_VECTORS');
    for (const item of response.data) {
      if (!Number.isInteger(item?.index) || item.index < 0 || item.index >= texts.length || Object.hasOwn(vectors,item.index)) throw Error('INVALID_VECTORS');
      vectors[item.index] = item.embedding;
    }
  }
  if (!Array.isArray(vectors) || vectors.length !== texts.length ||
      vectors.some(vector => !validVector(vector,profile.dimensions))) throw Error('INVALID_VECTORS');
  return vectors;
}
