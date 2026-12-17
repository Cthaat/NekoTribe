/**
 * 公开服务条款与政策版本引用解析工具。
 * 职责：校验路由参数中的条款版本标识符（`<条款编号>.<64位小写SHA-256摘要>`），
 * 并按编号、版本哈希与语言三元组从静态条款目录中定位对应的不可变条款快照。
 */

/** 单条公开条款文档快照的数据结构。 */
export interface PublicTermsReference {
  readonly id: number;
  readonly version: string;
  readonly locale: string;
  readonly href: string;
  readonly title: string;
  readonly blocks: readonly string[];
}

/**
 * 根据查询参数 `query` 与当前语言 `locale` 在 `catalog` 中解析对应的公开条款引用。
 * 约束：`query` 必须严格匹配 `^[1-8]\.[0-9a-f]{64}$`（1~8 号条款 + 64 位小写十六进制版本摘要），
 * 仅当编号、版本摘要与语言三者完全一致时返回对应条目，否则返回 `null`。
 */
export function resolvePublicTermsReference(
  catalog: readonly PublicTermsReference[],
  query: unknown,
  locale: string
): PublicTermsReference | null {
  if (typeof query !== 'string') return null;
  const match = /^([1-8])\.([0-9a-f]{64})$/.exec(query);
  if (!match || match[0] !== query) return null;
  return catalog.find(reference =>
    reference.id === Number(match[1]) && reference.version === match[2] && reference.locale === locale
  ) ?? null;
}
