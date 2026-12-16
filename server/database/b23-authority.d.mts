// server/database/b23-authority.mjs 的 TypeScript 类型声明。
// 描述 B2.3 知识文档数据库迁移权威源的只读校验和映射、就绪断言契约以及加载入口函数。
import type { SchemaAdapter } from './schema.mjs';

// 经过哈希校验后加载的 B2.3 迁移权威实例。
interface B23Authority {
  // 冻结的步骤 ID 到 SHA-256 校验和映射表，用于校验 n_schema_migrations 账本记录。
  migrationChecksums: Readonly<Record<string, string>>;
  // 使用只读数据库适配器校验群组知识文档相关的表结构与迁移记录是否已就绪。
  assertSchemaReady(adapter: SchemaAdapter): Promise<void>;
}

// 本地 schema-definition.mjs 中定义的所有遗留迁移步骤 ID 集合。
export const legacyMigrationStepIds: ReadonlySet<string>;
// 根据环境变量按需加载并缓存 B2.3 权威源；未配置时返回 null。
export function configuredB23Authority(): Promise<B23Authority | null>;
// 加载 B2.3 权威源并验证其校验和完整覆盖且一致于本地所有迁移步骤。
export function verifiedB23SchemaAuthority(): Promise<B23Authority | null>;
