// AI 模型配置解析、校验与角色路由器（`AiModelRouter`）。
// 负责验证提供商、模型 Profile 与四大业务角色（knowledge/writing/agent/moderation）的能力绑定不变量，
// 提供冻结不可变的 `AiModelSelection` 快照及带乐观版本检查的配置热替换，同时导出基础 URL 规范化器。

/** 平台支持的四个 AI 业务角色。 */
export type AiRole = 'knowledge' | 'writing' | 'agent' | 'moderation';
/** 模型可声明的扩展能力标记。 */
export type AiCapability = 'tools' | 'structured-output' | 'vision';
/** 受支持的底层模型接口适配器类型。 */
export type AiAdapter = 'openai-compatible' | 'ollama';
/** 数据库消息表 `config_revision` 字段允许存储的最大修订号（15 位十进制正整数）。 */
export const MAX_STORED_MODEL_REVISION = 999999999999999;
export type AiConfigurationErrorCode = 'INVALID_CONFIGURATION' | 'UNKNOWN_ROLE' |
  'UNSUPPORTED_CAPABILITY' | 'STALE_CONFIGURATION' | 'REVISION_REUSED';

/** 模型配置解析、角色路由或热更新失败时抛出的结构化错误。 */
export class AiConfigurationError extends Error {
  readonly code: AiConfigurationErrorCode;
  constructor(code: AiConfigurationErrorCode) {
    super({
      INVALID_CONFIGURATION: 'AI model configuration is invalid',
      UNKNOWN_ROLE: 'AI model role is unknown',
      UNSUPPORTED_CAPABILITY: 'AI model capability is unsupported',
      STALE_CONFIGURATION: 'AI model configuration has changed',
      REVISION_REUSED: 'AI model configuration requires a newer revision'
    }[code]);
    this.name = 'AiConfigurationError';
    this.code = code;
  }
}

/** 规范化后的单个模型提供商配置。 */
interface Provider {
  readonly id: string;
  readonly adapter: AiAdapter;
  readonly baseUrl: string;
  readonly apiKeyEnv: string | null;
}

/** 规范化后的单个模型 Profile 配置。 */
interface Model {
  readonly id: string;
  readonly providerId: string;
  readonly model: string;
  readonly modelVersion?: string;
  readonly capabilities: readonly AiCapability[];
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
}

/** 校验通过且深度冻结的完整配置快照。 */
interface Configuration {
  readonly revision: number;
  readonly providers: readonly Provider[];
  readonly models: readonly Model[];
  readonly bindings: Readonly<Record<AiRole, string>>;
}

/** 路由选型产出的冻结模型执行快照，直接传入 `AiInferenceTransport`。 */
export interface AiModelSelection {
  readonly configurationRevision: number;
  readonly role: AiRole;
  readonly profileId: string;
  readonly providerId: string;
  readonly adapter: AiAdapter;
  readonly baseUrl: string;
  readonly model: string;
  readonly modelVersion?: string;
  readonly apiKeyEnv: string | null;
  readonly capabilities: readonly AiCapability[];
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
}

const roles: readonly AiRole[] = ['knowledge', 'writing', 'agent', 'moderation'];
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 校验可选的模型版本标识字符串（不含空白，最长 128 字符）。 */
export function validAiModelVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(value) && !/\s/.test(value);
}
function fail(code: AiConfigurationErrorCode = 'INVALID_CONFIGURATION'): never { throw new AiConfigurationError(code); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  if (required.some(key => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) fail();
}
function array(value: unknown): unknown[] { if (!Array.isArray(value) || !value.length) fail(); return Array.from(value); }
function text(value: unknown): string {
  if (typeof value !== 'string' || !value || /^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u.test(value)) fail();
  return value;
}
function id(value: unknown): string { const result = text(value); if (!identifier.test(result)) fail(); return result; }
function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > maximum) fail();
  return value;
}
function capability(value: unknown, code: AiConfigurationErrorCode = 'INVALID_CONFIGURATION'): AiCapability {
  if (value !== 'tools' && value !== 'structured-output' && value !== 'vision') fail(code);
  return value;
}
function capabilities(value: unknown, code: AiConfigurationErrorCode = 'INVALID_CONFIGURATION'): readonly AiCapability[] {
  if (!Array.isArray(value)) fail(code);
  const result = Array.from(value, (item: unknown) => capability(item, code));
  if (new Set(result).size !== result.length) fail(code);
  return Object.freeze(result.sort());
}

/**
 * 严格校验并规范化 HTTP/HTTPS 基础 URL（移除尾部斜杠）。
 * 拒绝空白/控制字符、查询串、锚点、反斜杠、内嵌用户名密码，并对数字尾段主机强制标准 4 段无前导零 IPv4 校验。
 */
export function normalizeAiHttpBaseUrl(value: unknown): string {
  const result = text(value);
  if (!/^https?:\/\//.test(result) || /[\p{White_Space}\uFEFF\u0000-\u0020\u007f]/u.test(result) ||
    result.includes('?') || result.includes('#') || result.includes('\\')) fail();
  const authority = result.slice(result.indexOf('://') + 3).split('/')[0];
  const parts = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::([0-9]+))?$/.exec(authority ?? '');
  if (!parts) fail();
  const host = parts[1];
  if (!host) fail();
  if (parts[2] !== undefined && (Number(parts[2]) < 1 || Number(parts[2]) > 65535)) fail();
  if (!host.startsWith('[')) {
    const dns = host.endsWith('.') ? host.slice(0, -1) : host;
    const labels = dns.split('.');
    if (host.length > 253 || labels.some(label => !/^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/.test(label))) fail();
    // 末段为纯数字或十六进制数时，阻止八进制/整型 IP 等歧义写法，仅接受标准四段十进制 IPv4。
    const last = labels[labels.length - 1] ?? '';
    if (/^(?:\d+|0x[0-9a-f]+)$/i.test(last)) {
      if (host.endsWith('.') || labels.length !== 4 || labels.some(label =>
        !/^(?:0|[1-9]\d{0,2})$/.test(label) || Number(label) > 255)) fail();
    }
  }
  try {
    const parsed = new URL(result);
    if (!parsed.hostname || parsed.username || parsed.password) fail();
  } catch { fail(); }
  return result.replace(/\/+$/, '');
}

/** 校验并冻结单个模型提供商配置（允许省略或置空 `apiKeyEnv` 以支持本地无密钥服务）。 */
function provider(value: unknown): Provider {
  const entry = record(value);
  keys(entry, ['id', 'adapter', 'baseUrl'], ['apiKeyEnv']);
  if (entry.adapter !== 'openai-compatible' && entry.adapter !== 'ollama') fail();
  let reference: string | null = null;
  if (entry.apiKeyEnv !== undefined && entry.apiKeyEnv !== null && entry.apiKeyEnv !== '') {
    reference = text(entry.apiKeyEnv);
    if (!/^[A-Z_][A-Z0-9_]*$/.test(reference)) fail();
  }
  return Object.freeze({ id: id(entry.id), adapter: entry.adapter, baseUrl: normalizeAiHttpBaseUrl(entry.baseUrl), apiKeyEnv: reference });
}

/** 校验并冻结单个模型 Profile，要求 `maxOutputTokens < contextWindowTokens`。 */
function model(value: unknown): Model {
  const entry = record(value);
  keys(entry, ['id', 'providerId', 'model', 'capabilities', 'contextWindowTokens', 'maxOutputTokens'], ['modelVersion']);
  const name = text(entry.model);
  if ([...name].length > 256) fail();
  const version = entry.modelVersion;
  if (version !== null && version !== undefined && !validAiModelVersion(version)) fail();
  const context = integer(entry.contextWindowTokens, 2147483647);
  const output = integer(entry.maxOutputTokens, 2147483647);
  if (output >= context) fail();
  return Object.freeze({ id: id(entry.id), providerId: id(entry.providerId), model: name,
    ...(version != null ? { modelVersion: version } : {}),
    capabilities: capabilities(entry.capabilities), contextWindowTokens: context, maxOutputTokens: output });
}

/**
 * 解析完整 AI 模型配置对象并验证跨实体不变量：
 * 1) schemaVersion=1 且修订号不超过存储上限；2) 提供商与模型 ID 全局唯一且引用有效；
 * 3) 四大角色均已绑定模型，其中 `agent` 必具 `tools` 能力、`moderation` 必具 `structured-output` 能力。
 */
function parse(value: unknown): Configuration {
  const entry = record(value);
  keys(entry, ['schemaVersion', 'revision', 'providers', 'models', 'bindings']);
  if (entry.schemaVersion !== 1) fail();
  const revision = integer(entry.revision);
  if (revision > MAX_STORED_MODEL_REVISION) fail('INVALID_CONFIGURATION');
  const providers = array(entry.providers).map(provider);
  const models = array(entry.models).map(model);
  if (new Set(providers.map(item => item.id)).size !== providers.length ||
    new Set(models.map(item => item.id)).size !== models.length) fail();
  if (models.some(item => !providers.some(provider => provider.id === item.providerId))) fail();
  const rawBindings = record(entry.bindings);
  keys(rawBindings, roles);
  const bindings = Object.freeze({ knowledge: id(rawBindings.knowledge), writing: id(rawBindings.writing),
    agent: id(rawBindings.agent), moderation: id(rawBindings.moderation) });
  for (const role of roles) {
    const selected = models.find(item => item.id === bindings[role]);
    if (!selected || (role === 'agent' && !selected.capabilities.includes('tools')) ||
      (role === 'moderation' && !selected.capabilities.includes('structured-output'))) fail();
  }
  return Object.freeze({ revision, providers: Object.freeze(providers), models: Object.freeze(models), bindings });
}

// Server-internal configuration only: this component never reads credentials,
// invokes a provider, or approves a URL for network access.
/** AI 模型配置内存路由器，提供角色选型、受审批 Profile 直选及带版本守卫的配置替换。 */
export class AiModelRouter {
  #configuration: Configuration;
  constructor(configuration: unknown) { this.#configuration = parse(configuration); }

  /** 按业务角色及调用方要求的附加能力选出冻结模型配置快照。 */
  select(role: string, requiredCapabilities: readonly string[] = []): AiModelSelection {
    if (!roles.includes(role as AiRole)) fail('UNKNOWN_ROLE');
    const selectedRole = role as AiRole;
    return this.selectModel(this.#configuration.bindings[selectedRole], selectedRole, requiredCapabilities);
  }

  // A deployment-approved text workflow may select a distinct existing profile.
  selectTextProfile(profileId: string): AiModelSelection {
    return this.selectModel(profileId, 'writing', []);
  }

  /** 按 Profile ID 组装冻结选型对象并核验能力集合满足 `requiredCapabilities`。 */
  private selectModel(profileId: string, selectedRole: AiRole, requiredCapabilities: readonly string[]): AiModelSelection {
    const required = capabilities(requiredCapabilities, 'UNSUPPORTED_CAPABILITY');
    const configuration = this.#configuration;
    const selected = configuration.models.find(item => item.id === profileId);
    if (!selected) fail();
    if (required.some(item => !selected.capabilities.includes(item))) fail('UNSUPPORTED_CAPABILITY');
    const target = configuration.providers.find(item => item.id === selected.providerId);
    if (!target) fail();
    return Object.freeze({ configurationRevision: configuration.revision, role: selectedRole,
      profileId: selected.id, providerId: target.id, adapter: target.adapter, baseUrl: target.baseUrl,
      model: selected.model, apiKeyEnv: target.apiKeyEnv, capabilities: Object.freeze([...selected.capabilities]),
      ...(selected.modelVersion !== undefined ? { modelVersion: selected.modelVersion } : {}),
      contextWindowTokens: selected.contextWindowTokens, maxOutputTokens: selected.maxOutputTokens });
  }

  /** 以乐观锁方式原子替换内部配置，要求预期版本号匹配且新版本号严格大于当前版本。 */
  replace(configuration: unknown, expectedRevision: number): void {
    if (expectedRevision !== this.#configuration.revision) fail('STALE_CONFIGURATION');
    const next = parse(configuration);
    if (next.revision <= this.#configuration.revision) fail('REVISION_REUSED');
    this.#configuration = next;
  }
}
