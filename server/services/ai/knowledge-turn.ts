// 单轮知识库问答（RAG）的纯编排状态机与索引分块切片工具。
// 将候选发现、水合校验、陈旧索引刷新重试、证据裁剪、推理调用及推理后二次水合复核封装为与传输/存储解耦的流程，
// 保证推理期间底层资料若发生变更即通过 `SOURCE_CHANGED` 中断输出。

import type { IndexedSource, KnowledgeSource } from './knowledge-source';
import { referenceKey, sourceReference } from './knowledge-citations';

/** 单轮知识问答状态机抛出的领域错误码。 */
export class KnowledgeTurnError extends Error {
  constructor(readonly code:'CANCELLED'|'INVALID_SOURCE'|'SOURCE_CHANGED'|'INVALID_ANSWER') { super(code); this.name='KnowledgeTurnError'; }
}

/** 检索发现的候选条目，外部向量/分块索引命中时会附带 0-based `chunk` 序号。 */
export type KnowledgeHit = IndexedSource & {chunk?: number};

/** 驱动单轮知识问答的外部依赖回调集合（由 `knowledge-service.ts` 注入具体实现）。 */
export interface KnowledgeTurnDependencies {
  discover:()=>Promise<KnowledgeHit[]>;
  refreshStale?:(hits:KnowledgeHit[])=>Promise<KnowledgeHit[] | null>;
  hydrate:(candidates:IndexedSource[])=>Promise<KnowledgeSource[]>;
  selectEvidence?:(sources:KnowledgeSource[], hits:KnowledgeHit[])=>KnowledgeSource[];
  infer:(sources:KnowledgeSource[],signal?:AbortSignal)=>Promise<string>;
}
const candidate=sourceReference;
const key=(source:IndexedSource)=>`${source.kind}:${source.id}`;

/**
 * 按索引分块协议截取正文切片（步长 640 码点、窗口 768 码点，保留 128 码点重叠）。
 * 块号越界（超出 `0..102`）或切片结果为空白时返回 `null`。
 */
export function indexedChunk(content:string,chunk:number):string[]|null {
  if(!Number.isInteger(chunk) || chunk<0 || chunk>102) return null;
  const start=chunk*640;
  const characters=Array.from(content).slice(start,start+768);
  return characters.join('').trim() ? characters : null;
}

/** 检测外部中止信号并在已取消时抛出 `CANCELLED`。 */
function checkCancelled(signal?:AbortSignal):void { if(signal?.aborted) throw new KnowledgeTurnError('CANCELLED'); }

/** 校验水合返回集合严格为候选列表的无重复子集，且每条的完整 `referenceKey`（含版本）完全匹配。 */
function checkedRows(candidates:IndexedSource[],rows:KnowledgeSource[]):KnowledgeSource[] {
  if (!Array.isArray(rows) || rows.length>candidates.length) throw new KnowledgeTurnError('INVALID_SOURCE');
  const expected=new Map(candidates.map(value=>[key(value),referenceKey(value)]));
  const seen=new Set<string>();
  for(const row of rows) {
    const id=key(row);
    if(seen.has(id) || !expected.has(id) || expected.get(id)!==referenceKey(row)) throw new KnowledgeTurnError('INVALID_SOURCE');
    seen.add(id);
  }
  return rows;
}

/** Isolated orchestration boundary; it does not persist answers or expose an HTTP route. */
// 执行完整的一轮知识问答状态流转：发现 -> 水合 -> 陈旧索引回退重试 -> 选证据 -> 推理 -> 推理后全量复核。
export async function runKnowledgeTurn(deps:KnowledgeTurnDependencies,signal?:AbortSignal):Promise<{answer:string|null;sources:IndexedSource[]}> {
  // 对命中列表执行去重检查、实时水合并剔除已越界或为空的分块命中。
  const hydrateHits=async(hits:KnowledgeHit[])=>{
    checkCancelled(signal);
    if(!Array.isArray(hits) || hits.length>20) throw new KnowledgeTurnError('INVALID_SOURCE');
    const candidates=hits.map(candidate);
    if(new Set(candidates.map(key)).size!==candidates.length) throw new KnowledgeTurnError('INVALID_SOURCE');
    const rows=checkedRows(candidates,await deps.hydrate(candidates)).map(row=>({...row}));
    checkCancelled(signal);
    const chunks=new Map(hits.map(hit=>[key(hit),hit.chunk]));
    return rows.filter(row=>{
      const chunk=chunks.get(key(row));
      return chunk===undefined || indexedChunk(row.content,chunk)!==null;
    });
  };
  checkCancelled(signal);
  let discovered=await deps.discover();
  let hydrated=await hydrateHits(discovered);
  // 若外部索引有命中但水合后全部过期失效，尝试通过 `refreshStale`（如数据库词法检索）执行一次兜底发现。
  if(discovered.length && !hydrated.length && deps.refreshStale) {
    const refreshed=await deps.refreshStale(discovered);
    checkCancelled(signal);
    if(refreshed!==null) {
      discovered=refreshed;
      hydrated=await hydrateHits(discovered);
    }
  }
  if(!hydrated.length) return {answer:null,sources:[]};
  const evidence=deps.selectEvidence?.(hydrated,discovered) ?? hydrated;
  const sources=hydrated.slice(0,evidence.length);
  const used=sources.map(candidate);
  const answer=await deps.infer(evidence.map(row=>({...row})),signal);
  checkCancelled(signal);
  if(typeof answer!=='string' || !answer || !answer.isWellFormed() || Buffer.byteLength(answer,'utf8')>65536) throw new KnowledgeTurnError('INVALID_ANSWER');
  // 推理结束后再次水合本轮实际依赖的来源，逐条比对定位信息与完整正文，防止推理窗口期内容被篡改或删除。
  const after=checkedRows(used,await deps.hydrate(used));
  checkCancelled(signal);
  const current=new Map(after.map(row=>[key(row),row]));
  if(after.length!==sources.length || sources.some(row=>{const item=current.get(key(row));return !item || item.post_id!==row.post_id || item.group_id!==row.group_id || item.content!==row.content;})) throw new KnowledgeTurnError('SOURCE_CHANGED');
  return {answer,sources:used};
}
