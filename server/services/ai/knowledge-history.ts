import type { IndexedSource, KnowledgeSource } from './knowledge-source';
import { parseKnowledgeAnswer, parseKnowledgeReference, referenceKey, sourceReference, validCitationLocation, wireKnowledgeReference, type RestoredCitation } from './knowledge-citations';
export type { RestoredCitation } from './knowledge-citations';

export class KnowledgeHistoryError extends Error {
  constructor(readonly code:'INVALID_HISTORY'|'SOURCE_CHANGED') {super(code);this.name='KnowledgeHistoryError';}
}
type KnowledgeMessage={answer:string;sources:IndexedSource[];dependencies?:IndexedSource[]};
const key=referenceKey;
function references(value:unknown):IndexedSource[] {
  if(!Array.isArray(value) || value.length<1 || value.length>20) throw new KnowledgeHistoryError('INVALID_HISTORY');
  const sources:IndexedSource[]=[];const seen=new Set<string>();
  for(const raw of value) {
    const source = parseKnowledgeReference(raw);
    if (!source) throw new KnowledgeHistoryError('INVALID_HISTORY');
    const identity = `${source.kind}:${source.id}`;
    if (seen.has(identity)) throw new KnowledgeHistoryError('INVALID_HISTORY');
    seen.add(identity);sources.push(source);
  }
  return sources;
}
function validate(value:unknown):KnowledgeMessage {
  if(!value || typeof value!=='object' || Array.isArray(value)) throw new KnowledgeHistoryError('INVALID_HISTORY');
  const body=value as Record<string,unknown>;
  if((body.version!==1 && body.version!==2) || Object.keys(body).length!==(body.version===1 ? 3 : 4) || typeof body.answer!=='string') throw new KnowledgeHistoryError('INVALID_HISTORY');
  const sources=references(body.sources);
  const dependencies=body.version===2 ? references(body.dependencies) : undefined;
  const allowed=dependencies ? new Set(dependencies.map(key)) : undefined;
  if(allowed && sources.some(source=>!allowed.has(key(source)))) throw new KnowledgeHistoryError('INVALID_HISTORY');
  try {
    const answer=parseKnowledgeAnswer(JSON.stringify({answer:body.answer,citations:sources.map(wireKnowledgeReference)}),sources);
    return {...answer,...(dependencies ? {dependencies} : {})};
  }
  catch {throw new KnowledgeHistoryError('INVALID_HISTORY');}
}
/** Stored content contains only the answer and versioned identifiers, never source text. */
export function encodeKnowledgeMessage(message:KnowledgeMessage):string {
  const version=message.dependencies ? 2 : 1;
  const wire = { version, answer:message.answer, sources:message.sources.map(wireKnowledgeReference),
    ...(message.dependencies ? {dependencies:message.dependencies.map(wireKnowledgeReference)} : {}) };
  validate(wire);
  const encoded=JSON.stringify(wire);
  if(Buffer.byteLength(encoded,'utf8')>65536) throw new KnowledgeHistoryError('INVALID_HISTORY');
  return encoded;
}
/** The caller must authenticate and supply a current, uncached source revalidation function. */
export async function restoreKnowledgeMessage(encoded:string,hydrate:(sources:IndexedSource[])=>Promise<KnowledgeSource[]>):Promise<KnowledgeMessage & {citations:RestoredCitation[];dependencyCitations?:RestoredCitation[]}> {
  if(typeof encoded!=='string' || Buffer.byteLength(encoded,'utf8')>65536) throw new KnowledgeHistoryError('INVALID_HISTORY');
  let raw:unknown;try {raw=JSON.parse(encoded);} catch {throw new KnowledgeHistoryError('INVALID_HISTORY');}
  const message=validate(raw);
  const required=message.dependencies ?? message.sources;
  const rows=await hydrate(required.map(s=>({...s})));
  if(!Array.isArray(rows) || rows.length!==required.length) throw new KnowledgeHistoryError('SOURCE_CHANGED');
  const expected=new Set(required.map(key));const actual=new Map<string,RestoredCitation>();
  for(const row of rows) {
    const id=key(row);
    if(!expected.has(id) || actual.has(id)) throw new KnowledgeHistoryError('SOURCE_CHANGED');
    if(!validCitationLocation(row)) throw new KnowledgeHistoryError('SOURCE_CHANGED');
    actual.set(id,{
      ...sourceReference(row),
      ...(row.post_id === undefined ? {} : {post_id:row.post_id}),
      ...(row.group_id === undefined ? {} : {group_id:row.group_id}),
    });
  }
  return {...message,citations:message.sources.map(source=>actual.get(key(source))!),
    ...(message.dependencies ? {dependencyCitations:required.map(source=>actual.get(key(source))!)} : {})};
}
