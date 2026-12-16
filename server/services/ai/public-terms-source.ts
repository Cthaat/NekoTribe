/**
 * 公共 AI 术语目录解析、检索与引用还原模块：强校验多语言条款静态目录结构，
 * 生成确定性条目标识与内容哈希版本，并提供精确子串发现与引用安全还原。
 */
import {createHash} from 'node:crypto';

/** 公共条款支持的语言代码。 */
type Locale='zh'|'en';
/** 对外暴露的最小术语证据引用（ID + 内容 SHA-256 版本）。 */
export interface TermsReference {kind:'terms';id:number;version:string}
/** 解析后的单条公共条款证据对象，包含标题、链接锚点与正文段落块。 */
export interface TermsSource extends TermsReference {key:string;locale:Locale;href:string;title:string;blocks:string[]}
/** 规范排序后的只读术语目录集合。 */
export type TermsCatalog=readonly TermsSource[];
/** 术语目录解析、检索或引用还原过程中的强类型错误。 */
export class TermsSourceError extends Error {
  constructor(readonly code:'INVALID_CATALOG'|'INVALID_QUERY'|'INVALID_REFERENCE') {super(code);this.name='TermsSourceError';}
}
/** 固定章节顺序，决定目录中每条文档的确定性数字 ID 分配。 */
const sections=['acceptance','accounts','conduct','termination'] as const;
/** 校验文本为合法 UTF-16/UTF-8、非纯空白且不超过 64 KiB。 */
const validText=(value:unknown):value is string=>typeof value==='string' && value.isWellFormed() && !!value.trim() && Buffer.byteLength(value,'utf8')<=65536;
/** 判断未知值是否为普通非数组对象。 */
const object=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' && !Array.isArray(value);
/** 防御性浅拷贝条目并复制段落数组，避免调用方修改内部只读目录。 */
const clone=(source:TermsSource):TermsSource=>({...source,blocks:[...source.blocks]});

/** Domain-separated UTF-8 length framing avoids ambiguity across arbitrary text blocks. */
// 计算单条条款内容的 SHA-256 版本摘要，将 ID、元信息、段落数及每段内容以长度前缀串接。
function version(id:number,key:string,locale:Locale,href:string,title:string,blocks:string[]):string {
  const hash=createHash('sha256').update('neko-ai-terms-v1\0','utf8');
  for(const value of [String(id),key,locale,href,title,String(blocks.length),...blocks]) hash.update(`${Buffer.byteLength(value,'utf8')}:`,'utf8').update(value,'utf8');
  return hash.digest('hex');
}

/** Compile the exact reviewed catalog; callers must separately authenticate and enforce deployment consistency. */
// 按固定双语 × 四章节契约编译原始术语目录，严格校验文档总数、锚点路径与段落数并生成确定性顺序。
export function parseTermsCatalog(input:unknown):TermsCatalog {
  if(!object(input) || input.id!=='AI-PUBLIC-TERMS-CATALOG' || input.revision!==1 || input.source!=='i18n/locales/{locale}.json#auth.terms.sections' || !Array.isArray(input.documents) || input.documents.length!==8) throw new TermsSourceError('INVALID_CATALOG');
  const rows:TermsSource[]=[];
  for(const [localeIndex,locale] of (['zh','en'] as const).entries()) {
    for(const [index,section] of sections.entries()) {
      const key=`terms.${section}`,href=`/${locale}/auth/terms#${section}`;
      // 每个 `(locale, section)` 组合必须恰好匹配唯一一条文档，杜绝缺失或重复。
      const matches=input.documents.filter(value=>object(value) && value.key===key && value.locale===locale);
      if(matches.length!==1) throw new TermsSourceError('INVALID_CATALOG');
      const item=matches[0];
      // 行为准则章节（conduct）契约规定含 5 个正文块，其余章节各含 1 个正文块。
      if(!object(item) || item.href!==href || !validText(item.title) || !Array.isArray(item.blocks) || item.blocks.length!==(section==='conduct'?5:1) || !item.blocks.every(validText)) throw new TermsSourceError('INVALID_CATALOG');
      const id=localeIndex*4+index+1,blocks=[...item.blocks] as string[];
      rows.push({kind:'terms',id,key,locale,href,title:item.title,blocks,version:version(id,key,locale,href,item.title,blocks)});
    }
  }
  return rows;
}

/** Exact case-sensitive substring matching, using the same input limits as post discovery. */
// 在已校验目录中按区分大小写的子串检索标题与正文块；拒绝控制字符、超 256 字节查询或越界 `limit`。
export function discoverPublicTerms(catalog:TermsCatalog,query:unknown,limit:unknown):TermsSource[] {
  if(typeof query!=='string' || !query.isWellFormed() || typeof limit!=='number' || !Number.isInteger(limit) || limit<1 || limit>20) throw new TermsSourceError('INVALID_QUERY');
  const term=query.trim();
  if(!term || /[\u0000-\u001f\u007f]/.test(term) || Buffer.byteLength(term,'utf8')>256) throw new TermsSourceError('INVALID_QUERY');
  return catalog.filter(row=>row.title.includes(term) || row.blocks.some(block=>block.includes(term))).slice(0,limit).map(clone);
}

/** Omit valid but stale or unknown references; malformed and duplicate references fail closed. */
// 按 ID 与 64 位版本摘要还原术语完整内容：格式非法、字段多余或重复 ID 直接抛错，已过时版本则安全忽略。
export function hydratePublicTerms(catalog:TermsCatalog,input:unknown):TermsSource[] {
  if(!Array.isArray(input) || input.length>20) throw new TermsSourceError('INVALID_REFERENCE');
  const seen=new Set<number>(),output:TermsSource[]=[];
  for(const item of input) {
    if(!object(item) || Object.keys(item).length!==3 || item.kind!=='terms' || typeof item.id!=='number' || !Number.isSafeInteger(item.id) || item.id<1 || item.id>999999999999999 || typeof item.version!=='string' || !/^[0-9a-f]{64}$/.test(item.version) || seen.has(item.id)) throw new TermsSourceError('INVALID_REFERENCE');
    seen.add(item.id);
    // 仅当 ID 与内容哈希完全匹配当前权威目录时才回填，防止展示已被修订的旧版条款。
    const found=catalog.find(row=>row.id===item.id && row.version===item.version);
    if(found) output.push(clone(found));
  }
  return output;
}
