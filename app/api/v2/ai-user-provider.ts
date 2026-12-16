// 用户自带 AI 提供商（BYOK）配置客户端：封装 /api/v2/users/me/ai-provider 的读取、保存、连通性校验与清除。
// 强制禁止 HTTP 重定向并对响应字段集合做精确白名单校验，防止密钥或异常配置被错误解析。
import { v2RequestData } from './client';

// 允许的提供商预设类型：站点默认端点或用户自选已提供的兼容端点
export type UserProviderPreset = 'default' | 'provided';
type ProviderConfig = {
  preset:UserProviderPreset;model:string;enabled:boolean;key_configured:true;revision:number;reconnect_required:boolean;
};
// 前端设置页展示用的提供商视图状态（含站点是否允许配置、可选预设列表与当前已保存配置）
export interface UserProviderView {
  setup_available:boolean;
  presets:Array<{id:UserProviderPreset;base_url:string}>;
  config:ProviderConfig|null;
}
// 提交保存或更新用户 AI 提供商配置时的入参（未更换密钥时可省略 api_key）
export interface UserProviderInput {
  preset:UserProviderPreset;
  model:string;
  enabled:boolean;
  api_key?:string;
}

const path = '/api/v2/users/me/ai-provider';
function record(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid provider settings');
  return value as Record<string,unknown>;
}
const validPreset = (value: unknown): value is UserProviderPreset => value === 'default' || value === 'provided';
// 模型名与 API Key 的前端格式守卫：仅允许安全 ASCII 字符并限制长度
export const validProviderModel = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
export const validProviderKey = (value: string) => /^[\x21-\x7e]{1,512}$/.test(value);

// 严格解码并校验提供商配置响应：要求字段数量精确匹配、预设无重复且必含 default、config 与 setup_available 一致
function decode(value: unknown): UserProviderView {
  const body = record(value);
  const {setup_available,presets,config} = body;
  if (Object.keys(body).length !== 3 || typeof setup_available !== 'boolean' ||
      !Array.isArray(presets) || presets.length < 1 || presets.length > 2) throw new Error('Invalid provider settings');
  const items = (presets as unknown[]).map(value=>{
    const item = record(value);
    const {id,base_url} = item;
    if (Object.keys(item).length !== 2 || !validPreset(id) || typeof base_url !== 'string' || !/^https?:\/\//.test(base_url)) {
      throw new Error('Invalid provider preset');
    }
    return {id,base_url};
  });
  if (new Set(items.map(item=>item.id)).size !== items.length || !items.some(item=>item.id === 'default')) {
    throw new Error('Invalid provider presets');
  }
  if (config === null) return {setup_available,presets:items,config:null};
  const saved = record(config);
  const {preset,model,enabled,key_configured,revision,reconnect_required} = saved;
  // 已保存配置仅在 setup_available 为 true 时合法，且服务端永远只返回 key_configured: true 而不回显明文密钥
  if (!setup_available || Object.keys(saved).length !== 6 || !validPreset(preset) || typeof model !== 'string' ||
      !validProviderModel(model) || typeof enabled !== 'boolean' || key_configured !== true ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
      typeof reconnect_required !== 'boolean') throw new Error('Invalid provider settings');
  return {setup_available,presets:items,config:{preset,model,enabled,key_configured,revision,reconnect_required}};
}

// 查询当前用户的 AI 提供商配置（redirect: 'error' 防止跨源重定向泄露凭据）
export async function getUserProvider(signal:AbortSignal) {
  return decode(await v2RequestData<unknown>(path,{signal,redirect:'error'}));
}
// 保存用户 AI 提供商配置，并校验回执中的预设、模型、启用状态已生效且不再需要重连
export async function putUserProvider(body:UserProviderInput,signal:AbortSignal) {
  const result = decode(await v2RequestData<unknown,UserProviderInput>(path,{method:'PUT',body,signal,redirect:'error'}));
  if (!result.config || result.config.preset !== body.preset || result.config.model !== body.model ||
      result.config.enabled !== body.enabled || result.config.reconnect_required) throw new Error('Invalid provider save receipt');
  return result;
}
// 触发服务端使用已保存密钥向目标 AI 提供商发起连通性测试，断言返回 { verified: true }
export async function verifyUserProvider(signal:AbortSignal) {
  const receipt = record(await v2RequestData<unknown>(path+'/test',{method:'POST',signal,redirect:'error'}));
  if (Object.keys(receipt).length !== 1 || receipt.verified !== true) throw new Error('Invalid provider test receipt');
}
// 删除当前用户保存的 AI 提供商配置及密钥，并校验空载荷回执
export async function removeUserProvider(signal:AbortSignal) {
  if (await v2RequestData<unknown>(path,{method:'DELETE',signal,redirect:'error'}) !== null) throw new Error('Invalid provider removal receipt');
}
