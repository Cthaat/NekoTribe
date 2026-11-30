import { createHash } from 'node:crypto';

export const approvedGroupCapability = 'group-knowledge-approved-v1';
export const documentCapability = 'group-knowledge-doc-v1';
export const documentCapabilityHeader = 'x-neko-knowledge-capability';
export const documentKind = 'group_knowledge_doc';
export const maxDocumentId = 999999999999999;

export function documentId(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= maxDocumentId;
}

export function documentVersion(group, id, revision, title, content) {
  const hash = createHash('sha256');
  for (const field of ['neko-group-knowledge-doc-v1', String(group), String(id), String(revision), title, content]) {
    const bytes = Buffer.from(field, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  return hash.digest('hex');
}

export function readableDocument(title, content) {
  return [[title, 256], [content, 65536]].every(([value, max]) =>
    typeof value === 'string' && value.isWellFormed() && /[^\p{White_Space}]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= max);
}
