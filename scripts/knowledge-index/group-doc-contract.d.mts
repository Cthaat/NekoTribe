/**
 * 群组知识文档与受审批群组检索契约的类型声明（对应 group-doc-contract.mjs）。
 * 供 Nuxt TypeScript 服务端与内部知识库检索服务的请求头、能力标识及文档版本计算保持静态类型一致。
 */
/** 受审批群组内容（帖子/评论）检索能力标识。 */
export const approvedGroupCapability: 'group-knowledge-approved-v1';
/** 群组知识文档检索能力标识。 */
export const documentCapability: 'group-knowledge-doc-v1';
/** 内部检索 HTTP 请求用于声明扩展能力的请求头名。 */
export const documentCapabilityHeader: 'x-neko-knowledge-capability';
/** 群组知识文档的统一源类型标识。 */
export const documentKind: 'group_knowledge_doc';
/** 允许的群组/文档/修订号最大正安全整数上限。 */
export const maxDocumentId: number;
/** 类型守卫：判断值是否为处于合法范围内的正安全整数 ID。 */
export function documentId(value: unknown): value is number;
/** 计算基于长度前缀编码的群组知识文档 SHA-256 内容版本摘要。 */
export function documentVersion(group: number, id: number, revision: number, title: string, content: string): string;
/** 判断文档标题与正文是否满足非空白、合法 UTF-16 及字节长度上限要求。 */
export function readableDocument(title: unknown, content: unknown): boolean;
