// server/database/schema-definition.mjs 的 TypeScript 类型声明。
// 暴露内容审核系统默认配置种子数组的只读结构，供服务端与迁移脚本共享类型约束。
export const moderationSettings: readonly {
  readonly key: string;
  readonly value: string;
  readonly value_type: 'boolean' | 'number' | 'string';
  readonly label: string;
  readonly description: string;
}[];
