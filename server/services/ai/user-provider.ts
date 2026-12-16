/**
 * 用户个人 AI 提供方配置管理与写作模型解析服务：
 * 负责读取安全视图、加密保存/删除个人模型配置、在线探活验证目标模型可用性，
 * 以及向 AI 写作服务暴露当前用户可用的 OpenAI 兼容模型绑定。
 */
import { setResponseHeader, type H3Event } from 'h3';
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/ai-user-provider.json';
import { requireFeatureSchema } from '~/server/database/readiness';
import { safeV2Action, v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Auth, v2BadRequest, v2Conflict, v2Connection, v2Execute, v2NotFound, v2Ok, v2One, v2ServerError } from '~/server/utils/v2';
import { hasTooManyAiBodyMembers, readBoundedAiBody } from './knowledge-search-body';
import type { AiModelSelection } from './model-configuration';
import { deploymentProviderKey, normalizeProviderBaseUrl, openUserProviderKey, sealUserProviderKey, userProviderPresets,
  validUserProviderKey, validUserProviderModel, validUserProviderPreset, type UserProviderBinding, type UserProviderPreset } from './user-provider-crypto';

/** 从数据库读取并通过完整性校验的个人 AI 提供方持久化记录。 */
interface StoredProvider extends UserProviderBinding {
  model: string;
  enabled: boolean;
  box: string;
  revision: number;
}

const feature = 'ai-user-provider' as const;
const maxRevision = 999_999_999_999_999;
const invalidInput: () => never = () => v2BadRequest('个人 AI 连接参数错误');
const changed: () => never = () => v2Conflict('个人 AI 连接已变更，请重新填写密钥');
/** 虚拟 API Key 环境标识：用于向 `AiModelSelection` 声明凭据由个人密文解封提供。 */
export const personalWritingKeyReference = 'PERSONAL_WRITING_CREDENTIAL';

/** 申请并在退出时确保关闭 Oracle 连接的轻量辅助包装。 */
async function withConnection<T>(event: H3Event, action:(connection: Connection)=>Promise<T>) {
  const connection = await v2Connection(event);
  try { return await action(connection); }
  finally { await connection.close(); }
}

/** 统一设置禁止缓存响应头、解析当前登录用户并包裹 V2 异常转换。 */
function privateAction<T>(event: H3Event, action:(ownerId:number)=>Promise<T>) {
  setResponseHeader(event,'Cache-Control','private, no-store');
  return safeV2Action(() => action(v2Auth(event).userId));
}

/** 读取并校验指定用户的持久化配置记录；数据库出现损坏或非法列值时直接抛 500。 */
async function currentProvider(connection: Connection, ownerId: number): Promise<StoredProvider | null> {
  const row = await v2One(connection,policy.sql.read,{user_id:ownerId});
  if (!row) return null;
  const {PRESET_ID:preset,BASE_URL:baseUrl,MODEL_NAME:model,SECRET_BOX:box,ENABLED:enabled,REVISION:revision} = row;
  if (!validUserProviderPreset(preset) || typeof baseUrl !== 'string' || normalizeProviderBaseUrl(baseUrl) !== baseUrl ||
      !validUserProviderModel(model) || typeof box !== 'string' || (enabled !== 0 && enabled !== 1) ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || revision > maxRevision) v2ServerError();
  return {ownerId,preset,baseUrl,model,box,enabled:enabled === 1,revision};
}

/**
 * 校验持久化配置的 `(preset, baseUrl)` 仍匹配当前部署预设，并尝试使用主密钥解封 API Key。
 * 若管理员调整了 `AI_USER_PROVIDER_URL` 或轮换了主密钥，将返回 null 触发重连提示。
 */
function currentCredential(master: Buffer, profile: StoredProvider) {
  const available = userProviderPresets().some(entry=>entry.id === profile.preset && entry.base_url === profile.baseUrl);
  return available ? openUserProviderKey(master,profile,profile.box) : null;
}

/** 构造对外返回的安全配置视图：绝不暴露密钥明文或密文，仅返回配置态与是否需要重新输入密钥。 */
function safeView(master: Buffer | null, profile: StoredProvider | null) {
  const config = master && profile ? {
    preset:profile.preset, model:profile.model, enabled:profile.enabled, key_configured:true, revision:profile.revision,
    reconnect_required:!currentCredential(master,profile),
  } : null;
  return {setup_available:master !== null,presets:userProviderPresets(),config};
}

/** 读取当前用户的个人 AI 提供方设置及部署可用预设列表。 */
export function readUserProvider(event: H3Event) {
  return privateAction(event, async ownerId => {
    const master = deploymentProviderKey();
    if (!master) return v2Ok(safeView(null,null));
    const profile = await withConnection(event,async connection => {
      await requireFeatureSchema(connection,feature);
      return currentProvider(connection,ownerId);
    });
    return v2Ok(safeView(master,profile));
  });
}

/**
 * 有界读取并校验保存配置的请求体。
 * 允许 3 个字段（不传 `api_key` 以沿用既有密文）或 4 个字段（显式更新 `api_key`），严防重复键。
 */
async function readSaveInput(event: H3Event): Promise<{preset:UserProviderPreset;model:string;enabled:boolean;key?:string}> {
  try {
    const body = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await readBoundedAiBody(event.node.req));
    const value: unknown = JSON.parse(body);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      const {preset,model,enabled,api_key:key} = value as Record<string,unknown>;
      if (keys.length === (key === undefined ? 3 : 4) && !hasTooManyAiBodyMembers(body,keys.length) &&
          validUserProviderPreset(preset) && validUserProviderModel(model) && typeof enabled === 'boolean' &&
          (key === undefined || validUserProviderKey(key))) return {preset,model,enabled,key};
    }
  } catch { /* Never include the request body in a configuration error. */ }
  return invalidInput();
}

/** 锁定目标用户行以串行化同一账号下的并发保存与删除操作。 */
async function lockProviderOwner(connection: Connection, ownerId: number) {
  if (!await v2One(connection,policy.sql.lock_user,{user_id:ownerId})) v2NotFound('用户不存在');
}

/**
 * 新增或更新当前用户的个人 AI 提供方配置。
 * 若省略 `api_key`，仅允许在预设与端点 URL 未变动且旧密文可正常解封的前提下沿用原密文，
 * 否则返回 409 要求用户重新提供密钥。
 */
export function saveUserProvider(event: H3Event) {
  return privateAction(event,async ownerId => {
    const input = await readSaveInput(event);
    const master = deploymentProviderKey();
    if (!master) v2ServiceUnavailable();
    const target = userProviderPresets().find(preset=>preset.id === input.preset);
    if (!target) invalidInput();
    const profile = await withConnection(event, async connection=>{
      await requireFeatureSchema(connection,feature);
      let committing = false;
      try {
        await lockProviderOwner(connection,ownerId);
        const previous = await currentProvider(connection,ownerId);
        const binding = {ownerId,preset:input.preset,baseUrl:target.base_url};
        let box: string;
        if (input.key === undefined) {
          // 首次创建必须提交 API Key；更新时若目标预设/端点变化或旧密文失效，则不可复用密文。
          if (!previous) invalidInput();
          if (previous.preset !== binding.preset || previous.baseUrl !== binding.baseUrl || !currentCredential(master,previous)) changed();
          box = previous.box;
        } else box = sealUserProviderKey(master,binding,input.key);
        const revision = (previous?.revision ?? 0) + 1;
        if (revision > maxRevision) changed();
        const params = {user_id:ownerId,preset_id:binding.preset,base_url:binding.baseUrl,model_name:input.model,
          secret_box:box,enabled:input.enabled ? 1 : 0,revision};
        if (await v2Execute(connection,policy.sql.save,params,false) !== 1) v2ServerError();
        committing = true;
        await connection.commit();
        return {...binding,model:input.model,enabled:input.enabled,box,revision};
      } catch (error) {
        // 提交阶段抛错不可回滚，直接返回 500；其余阶段先回滚事务再透传原始业务错误。
        if (committing) v2ServerError();
        try { await connection.rollback(); } catch { v2ServerError(); }
        throw error;
      }
    });
    return v2Ok(safeView(master,profile));
  });
}

/** 事务加锁删除当前用户的个人 AI 提供方配置。 */
export function deleteUserProvider(event: H3Event) {
  return privateAction(event,async ownerId => {
    await withConnection(event,async connection=>{
      await requireFeatureSchema(connection,feature);
      let committing = false;
      try {
        await lockProviderOwner(connection,ownerId);
        await v2Execute(connection,policy.sql.delete,{user_id:ownerId},false);
        committing = true;
        await connection.commit();
      } catch (error) {
        if (committing) v2ServerError();
        try { await connection.rollback(); } catch { v2ServerError(); }
        throw error;
      }
    });
    return v2Ok(null);
  });
}

/**
 * 有界读取 OpenAI 兼容 `/models` 端点响应（限制不超过 `policy.test_max_response_bytes`），
 * 校验用户配置的 `model` 是否出现在 `data[].id` 模型列表中。
 */
async function matchesModel(response: Response, model: string) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return false;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > policy.test_max_response_bytes) return false;
      chunks.push(value);
    }
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)));
    return !!parsed && typeof parsed === 'object' && 'data' in parsed && Array.isArray(parsed.data) &&
      (parsed.data as unknown[]).some(item=>!!item && typeof item === 'object' && 'id' in item && item.id === model);
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

/** 实时测试当前用户已保存的个人 AI 连接是否可达且包含所配置的模型。 */
export function testUserProvider(event: H3Event) {
  return privateAction(event,async ownerId => {
    const master = deploymentProviderKey();
    if (!master) v2ServiceUnavailable();
    const profile = await withConnection(event,async connection=>{
      await requireFeatureSchema(connection,feature);
      return currentProvider(connection,ownerId);
    });
    if (!profile) v2NotFound('个人 AI 连接不存在');
    const credential = currentCredential(master,profile);
    if (!credential) changed();
    try {
      const response = await fetch(profile.baseUrl+'/models',{
        redirect:'error',signal:AbortSignal.timeout(policy.test_timeout_ms),
        headers:{Authorization:`Bearer ${credential}`,Accept:'application/json'},
      });
      if (!await matchesModel(response,profile.model)) v2ServiceUnavailable();
    } catch { v2ServiceUnavailable(); }
    return v2Ok({verified:true});
  });
}

/** 个人写作模型解析结果：`unusable` 表示用户已启用个人配置但凭据失效（禁止静默回落公共模型）。 */
type WritingProvider = {kind:'unusable'} | {kind:'personal'; selection:AiModelSelection; credential:string};

/**
 * 为 AI 写作场景解析指定用户的个人模型绑定。
 * 未配置或未启用时返回 null（调用方使用默认平台模型）；已启用但无法解密时返回 `unusable`。
 */
export async function personalWritingProvider(event: H3Event, ownerId: number): Promise<WritingProvider | null> {
  const master = deploymentProviderKey();
  if (!master) return null;
  const profile = await withConnection(event,async connection=>{
    await requireFeatureSchema(connection,feature);
    return currentProvider(connection,ownerId);
  });
  if (!profile?.enabled) return null;
  const credential = currentCredential(master,profile);
  if (!credential) return {kind:'unusable'};
  return {kind:'personal',credential,selection:{
    role:'writing',adapter:'openai-compatible',baseUrl:profile.baseUrl,model:profile.model,profileId:policy.profile_id,
    providerId:profile.preset,configurationRevision:profile.revision,apiKeyEnv:personalWritingKeyReference,
    capabilities:[],contextWindowTokens:policy.context_window_tokens,maxOutputTokens:policy.max_output_tokens,
  }};
}

/**
 * 查询当前用户个人写作模型的可用性状态：
 * `true` 表示个人模型就绪，`null` 表示未启用个人配置，`false` 表示已启用但失效或查询异常。
 */
export async function personalWritingAvailability(event: H3Event): Promise<boolean | null> {
  try {
    const profile = await personalWritingProvider(event,v2Auth(event).userId);
    return profile ? profile.kind === 'personal' : null;
  } catch {
    return false;
  }
}
