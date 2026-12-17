/**
 * 知识库向量索引共享配置、配置文件校验与指纹计算模块。
 * 统一定义文本分片窗口、嵌入批大小、三类集合命名空间正则（public / group / group-document），
 * 并提供严格字段白名单解析、URL/凭据合法性校验及防模型漂移的配置指纹计算。
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// 文本切分参数、单批最大嵌入数（含探针槽位）、固定探针文本及各类集合/版本/凭据白名单正则
export const chunkSize = 768;
export const chunkOverlap = 128;
export const embeddingBatch = 8;
export const verificationText = 'NekoTribe public knowledge index';
export const maxSourceId = 999_999_999_999_999;
export const versionPattern = /^[0-9a-f]{64}$/;
const collectionPattern = /^neko_knowledge_[a-z0-9][a-z0-9_]{0,47}$/;
const documentCollectionPattern = /^neko_group_doc_[a-z0-9][a-z0-9_]{0,47}$/;
const groupCollectionPattern = /^neko_group_knowledge_[a-z0-9][a-z0-9_]{0,47}$/;
const revisionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const envPattern = /^AI_EMBEDDING_KEY_[A-Z0-9_]{1,46}$/;

/** 校验并规范化外部服务根 URL：仅允许 http/https，禁止携带凭据、查询参数、片段或首尾空白，并去除末尾斜杠。 */
export function baseUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || value.trim() !== value) throw Error('INVALID_URL');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('INVALID_URL');
  return url.href.replace(/\/+$/, '');
}

/** 读取并解析索引配置文件（限制 16KB 严格 UTF-8 JSON），同时断言其 scope 与调用方预期一致。 */
export async function readProfile(path, scope = 'public') {
  if (!path) throw Error('PROFILE_REQUIRED');
  const file = await readFile(path);
  if (file.length > 16384) throw Error('INVALID_PROFILE');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(file));
  const profile = parseProfile(value);
  if ((profile.scope ?? 'public') !== scope) throw Error('INVALID_PROFILE');
  return profile;
}

/** 严格校验索引配置对象：要求字段集精确匹配（不允许额外键）、集合前缀与 scope 一致、维度在 1..4096 且凭据环境变量名合规。 */
export function parseProfile(value) {
  const group = value?.scope === 'group';
  const documents = value?.scope === 'group-document';
  const fields = ['version','collection','adapter','baseUrl','model','modelRevision','dimensions','keyEnv'];
  if (group || documents) fields.push('scope');
  if (!value || Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value,key)) ||
      value.version !== 1 || typeof value.collection !== 'string' || !(documents ? documentCollectionPattern : group ? groupCollectionPattern : collectionPattern).test(value.collection) ||
      !['ollama','openai-compatible'].includes(value.adapter) || typeof value.model !== 'string' ||
      !value.model || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/.test(value.model) ||
      typeof value.modelRevision !== 'string' || !revisionPattern.test(value.modelRevision) ||
      !Number.isInteger(value.dimensions) || value.dimensions < 1 || value.dimensions > 4096 ||
      (value.keyEnv !== null && (typeof value.keyEnv !== 'string' || !envPattern.test(value.keyEnv)))) throw Error('INVALID_PROFILE');
  const {version,collection,adapter,model,modelRevision,dimensions,keyEnv} = value;
  return {version,collection,adapter,baseUrl:baseUrl(value.baseUrl),model,modelRevision,dimensions,keyEnv,...((group || documents) ? {scope:value.scope} : {})};
}

/** 计算包含配置全字段与分片窗口参数的 SHA-256 指纹，用于检测索引配置或切分策略是否发生变化。 */
export function profileFingerprint(profile) {
  return createHash('sha256').update(JSON.stringify({profile,chunkSize,chunkOverlap})).digest('hex');
}

/** 计算剥离 collection 名称后的嵌入指纹，供审批文件绑定模型与分片策略而不绑定具体集合实例名。 */
export function documentEmbeddingFingerprint({collection: _collection, ...profile}) {
  return profileFingerprint(profile);
}

/** 校验凭据为 1..512 字符的可打印 ASCII 字符串（不含空白与控制字符）。 */
export function credential(value) {
  if (typeof value !== 'string' || !/^[!-~]{1,512}$/.test(value)) throw Error('CREDENTIAL_REQUIRED');
  return value;
}

export const groupSourceKinds = ['group_post','group_comment'];
const sourceKinds = ['post','comment','terms',...groupSourceKinds];

/** 判断群组 ID 是否为正安全整数。 */
export function validGroupId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

/** 校验 Qdrant 返回的候选源元数据（类型白名单、安全 ID 范围，其中 terms 上限为 8，以及 64 位 SHA-256 版本号）。 */
export function validCandidate(value) {
  return value && sourceKinds.includes(value.kind) &&
    Number.isSafeInteger(value.id) && value.id >= 1 && value.id <= (value.kind === 'terms' ? 8 : maxSourceId) &&
    typeof value.version === 'string' && versionPattern.test(value.version);
}
