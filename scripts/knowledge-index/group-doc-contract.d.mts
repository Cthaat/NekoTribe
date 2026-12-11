export const approvedGroupCapability: 'group-knowledge-approved-v1';
export const documentCapability: 'group-knowledge-doc-v1';
export const documentCapabilityHeader: 'x-neko-knowledge-capability';
export const documentKind: 'group_knowledge_doc';
export const maxDocumentId: number;
export function documentId(value: unknown): value is number;
export function documentVersion(group: number, id: number, revision: number, title: string, content: string): string;
export function readableDocument(title: unknown, content: unknown): boolean;
