// server/database/schema.mjs 的 TypeScript 类型声明。
// 定义受管数据库特性名集合、通用只读/迁移适配器接口、检查结果结构以及规划/探测/执行 API。

// 支持显式检查与就绪断言的数据库增量特性标识联合类型。
export type SchemaFeature = 'two-factor' | 'groups' | 'moderation' | 'media' | 'user-settings' | 'ai-conversations' | 'ai-terms' | 'ai-skills' | 'recommendation-feedback' | 'ai-moderation-feedback' | 'media-access-scope' | 'ai-user-provider' | 'direct-message-extras' | 'post-polls' | 'post-drafts' | 'profile-pinned-post' | 'post-markdown' | 'passkey-auth' | 'github-oauth';

// 数据库执行适配器抽象：兼容请求期只读连接封装与迁移 CLI 连接。
export interface SchemaAdapter {
  execute(sql: string, binds?: Record<string, unknown>): Promise<{
    rows?: Record<string, unknown>[];
    outBinds?: Record<string, unknown>;
  }>;
}

// 单个迁移步骤的模式巡检结果：ready=完全匹配，missing=待创建，repair=需安全修复约束，incompatible=结构冲突需人工介入。
export interface SchemaCheck {
  feature: SchemaFeature;
  id: string;
  status: 'ready' | 'missing' | 'incompatible' | 'repair';
  recorded: boolean;
}

// 当目标特性存在非 ready 步骤时由 assertSchemaReady 抛出的专用异常类型。
export class SchemaReadinessError extends Error {}

// 从索引 DDL 中提取目标表名与有序索引列定义。
export function describeIndex(step: { sql: string }): { table: string; columns: string[] };
// 生成所有特性的迁移计划与步骤 SHA-256 校验和清单。
export function planSchema(): { feature: SchemaFeature; steps: { id: string; kind: string; name: string; checksum: string }[] }[];
// 对指定特性（或全部特性）执行数据字典与迁移账本检查。
export function checkSchema(adapter: SchemaAdapter, feature?: SchemaFeature): Promise<SchemaCheck[]>;
// 断言指定特性全部步骤处于 ready 状态，否则抛出 SchemaReadinessError。
export function assertSchemaReady(adapter: SchemaAdapter, feature: SchemaFeature): Promise<void>;
// 在同一连接上对同一特性的并发就绪检查进行单飞合并（不缓存已完成结果）。
export function coalesceReadinessCheck(connection: object, feature: SchemaFeature, check: () => Promise<void>): Promise<void>;
// 在会话级排他锁保护下依次应用全部缺失/可修复步骤并写入迁移账本。
export function applySchema(adapter: SchemaAdapter): Promise<{ steps: number }>;
// 规范化 Oracle CHECK/DEFAULT 表达式文本，保留字符串字面量大小写并消除无害空白与外层括号差异。
export function normalizeExpression(value: unknown): string;
