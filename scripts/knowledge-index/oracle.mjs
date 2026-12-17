/**
 * 知识库索引 Oracle 只读数据源读取与表结构检查模块。
 * 使用专用 AI_INDEX_ORACLE_* 账号开启 SET TRANSACTION READ ONLY 一致性快照事务，
 * 按主键游标分页读取公开内容（帖子/评论/公开群组/已发布条款）或群组内容，并计算确定性源版本哈希。
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadMaintenanceRuntime } from '../ai-public-terms-maintenance.mjs';
import { loadOracleDriver } from '../migrate-db.mjs';
import { maxSourceId, validGroupId } from './config.mjs';

const root = fileURLToPath(new URL('../../',import.meta.url));
const PAGE = 100;
/**
 * 构造群组帖子与群组评论的分页查询模板：
 * - group=false（公开索引）：限定 g.privacy='public'，不返回 group_id
 * - group=true（群组索引）：包含非公开群组并返回 group_id；restricted=true 时进一步按单个受审批群组及 64KB 长度过滤
 */
function groupSources(group, restricted = false) {
  const groupColumn = group ? ',p.group_id AS group_id' : '';
  const privacy = group ? '' : " AND g.privacy='public'";
  const maxGroupId = group ? ':max_group_id' : ':max_id';
  const groupFilter = restricted ? ' AND p.group_id=:approved_group' : '';
  const contentFilter = alias => restricted ? ` AND DBMS_LOB.GETLENGTH(${alias}.content) BETWEEN 1 AND 65536` : '';
  return [
    ['group_post',`SELECT p.post_id AS source_id,p.post_id AS post_id,p.content${groupColumn} FROM n_group_posts p
      JOIN n_groups g ON g.group_id=p.group_id${privacy} AND g.is_active=1 AND g.is_deleted=0
      JOIN n_users a ON a.user_id=p.author_id AND a.is_active=1
      WHERE p.post_id>:after_id AND p.post_id<=:max_id AND p.group_id BETWEEN 1 AND ${maxGroupId}
      AND p.is_deleted=0${groupFilter}${contentFilter('p')}
      ORDER BY p.post_id FETCH FIRST 100 ROWS ONLY`],
    ['group_comment',`SELECT c.comment_id AS source_id,p.post_id,c.content${groupColumn} FROM n_group_comments c
      JOIN n_group_posts p ON p.post_id=c.post_id AND p.is_deleted=0
      JOIN n_groups g ON g.group_id=p.group_id${privacy} AND g.is_active=1 AND g.is_deleted=0
      JOIN n_users a ON a.user_id=p.author_id AND a.is_active=1
      JOIN n_users ca ON ca.user_id=c.author_id AND ca.is_active=1
      WHERE c.comment_id>:after_id AND c.comment_id<=:max_id AND p.post_id BETWEEN 1 AND :max_id
      AND p.group_id BETWEEN 1 AND ${maxGroupId} AND c.is_deleted=0${groupFilter}${contentFilter('c')}
      ORDER BY c.comment_id FETCH FIRST 100 ROWS ONLY`],
  ];
}

// 公开知识索引涵盖的数据库源：公开帖子、公开帖子下的评论以及公开群组内的帖子和评论
const publicSources = [
  ['post',`SELECT p.post_id AS source_id,p.post_id AS post_id,p.content FROM n_posts p
    JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
    WHERE p.post_id>:after_id AND p.post_id<=:max_id AND p.visibility='public' AND p.is_deleted=0
    AND DBMS_LOB.GETLENGTH(p.content) BETWEEN 1 AND 65536
    ORDER BY p.post_id FETCH FIRST 100 ROWS ONLY`],
  ['comment',`SELECT c.comment_id AS source_id,p.post_id,c.content FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id
    JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
    JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1
    WHERE c.comment_id>:after_id AND c.comment_id<=:max_id AND p.post_id BETWEEN 1 AND :max_id
    AND c.is_deleted=0 AND p.visibility='public' AND p.is_deleted=0
    AND DBMS_LOB.GETLENGTH(c.content) BETWEEN 1 AND 65536
    ORDER BY c.comment_id FETCH FIRST 100 ROWS ONLY`],
  ...groupSources(false),
];
const scopedGroupSources = groupSources(true);
const approvedGroupSources = new Map(groupSources(true,true));
const validId = value => Number.isSafeInteger(value) && value >= 1 && value <= maxSourceId;
/** 基于固定协议前缀、源类型、源 ID、所属帖子 ID 与正文内容计算 SHA-256 版本哈希（用于变更检测与复用）。 */
function groupSourceVersion(kind,id,post,content) {
  return createHash('sha256').update(`neko-ai-source-v1\0${kind}\0${id}\0${post}\0`).update(content).digest('hex');
}

/** 分页或按精确 ID 读取单个已审批群组的帖子/评论，严格核验返回行数、单调 ID、群组归属与 UTF-16 合法性。 */
export async function readApprovedGroupPage(connection,options,kind,groupId,after,exactId) {
  const sql = approvedGroupSources.get(kind);
  if (!sql || !validId(groupId) || !Number.isSafeInteger(after) || after<0 ||
      (exactId !== undefined && (!validId(exactId) || exactId<=after))) throw Error('INVALID_SOURCE_SCOPE');
  const query = exactId === undefined ? sql : 'SELECT * FROM ('+sql+') WHERE source_id=:exact_id';
  const {rows} = await connection.execute(query,{
    after_id:after,max_id:maxSourceId,max_group_id:maxSourceId,approved_group:groupId,
    ...(exactId === undefined ? {} : {exact_id:exactId})
  },options);
  if (!rows || rows.length > (exactId === undefined ? PAGE : 1)) throw Error('INVALID_SOURCE_PAGE');
  return rows.map(({SOURCE_ID:id,POST_ID:post,CONTENT:content,GROUP_ID:group})=>{
    if (!validId(id) || id<=after || !validId(post) || group!==groupId ||
        (kind==='group_post' && post!==id) || typeof content!=='string' || !content.isWellFormed()) throw Error('INVALID_SOURCE_ROW');
    const version = groupSourceVersion(kind,id,post,content);
    return {kind,id,group_id:group,version,text:content};
  });
}

const sourceBinds = (after, group) => ({after_id:after,max_id:maxSourceId,...(group ? {max_group_id:Number.MAX_SAFE_INTEGER} : {})});

/** 按主键递增游标流式遍历一组 SQL 源：逐行校验不变量并跳过空内容或超过 64KB 的超长文本。 */
async function* readSources(sources, connection, options, signal, group = false) {
  for (const [kind,sql] of sources) {
    let after = 0;
    let page;
    do {
      signal?.throwIfAborted();
      page = (await connection.execute(sql,sourceBinds(after,group),options)).rows;
      signal?.throwIfAborted();
      if (page.length > PAGE) throw Error('INVALID_SOURCE_PAGE');
      for (const {SOURCE_ID:id,POST_ID:post,CONTENT:content,GROUP_ID:groupId} of page) {
        if (!validId(id) || id <= after || !validId(post) ||
            (group && !validGroupId(groupId)) ||
            ((kind === 'post' || kind === 'group_post') && post !== id) ||
            typeof content !== 'string' || !content.isWellFormed()) throw Error('INVALID_SOURCE_ROW');
        after = id;
        if (!content || Buffer.byteLength(content) > 65536) continue;
        const version = groupSourceVersion(kind,id,post,content);
        yield {kind,id,version,content,...(group ? {group_id:groupId} : {})};
      }
    } while (page.length === PAGE);
  }
}

/** 在已开启的只读快照连接上读取全量公开帖子、评论及公开群组源。 */
export function readPublicSources(connection, options, signal) {
  return readSources(publicSources,connection,options,signal);
}

/** 读取数据库公开条款发布开关（n_ai_terms_active），启用时比对本地权威目录摘要后逐条产出条款文档。 */
async function* publishedTerms(connection, options) {
  const result = await connection.execute('SELECT catalog_digest, enabled FROM n_ai_terms_active WHERE singleton_id=1',{},options);
  if (result.rows.length > 1) throw Error('TERMS_AUTHORITY_INVALID');
  const row = result.rows[0];
  if (!row || row.ENABLED === 0) return;
  const runtime = await loadMaintenanceRuntime();
  const catalog = JSON.parse(await readFile(new URL('../../specifications/requirements/ai-public-terms-catalog.json', import.meta.url),'utf8'));
  if (row.ENABLED !== 1 || row.CATALOG_DIGEST !== runtime.termsCatalogDigest(catalog)) throw Error('TERMS_AUTHORITY_MISMATCH');
  for (const term of runtime.parseTermsCatalog(catalog)) {
    const content = [term.title,...term.blocks].join('\n');
    if (Buffer.byteLength(content) <= 65536) yield {kind:'terms',id:term.id,version:term.version,content};
  }
}

/** 通过 WHERE 1=0 零行探测校验每条快照 SQL 在目标数据库中的语法、表列存在性与只读权限。 */
async function checkSources(sources, connection, options, signal, group = false) {
  const results = [];
  for (const [source, sql] of sources) {
    signal?.throwIfAborted();
    try {
      // Parse the exact snapshot query against the deployment schema without fetching content.
      await connection.execute(`SELECT * FROM (${sql}) WHERE 1=0`, sourceBinds(0,group), options);
      signal?.throwIfAborted();
      results.push({source,ok:true});
    } catch {
      signal?.throwIfAborted();
      results.push({source,ok:false,code:'SOURCE_READ_UNAVAILABLE'});
    }
  }
  return results;
}

/** 校验全部公开数据库源及公开条款权威发布状态是否就绪。 */
export async function checkPublicSources(connection, options, signal) {
  const results = await checkSources(publicSources,connection,options,signal);
  try {
    let published = false;
    for await (const _ of publishedTerms(connection, options)) {
      signal?.throwIfAborted();
      published = true;
    }
    signal?.throwIfAborted();
    results.push({source:'terms',ok:true,published});
  } catch (error) {
    signal?.throwIfAborted();
    const expected = ['TERMS_AUTHORITY_INVALID','TERMS_AUTHORITY_MISMATCH'];
    const code = expected.includes(error?.message) ? error.message : 'SOURCE_READ_UNAVAILABLE';
    results.push({source:'terms',ok:false,code});
  }
  return {ready:results.every(result => result.ok),results};
}

/** 建立 Oracle 连接并开启 SET TRANSACTION READ ONLY 快照事务（15 秒超时，CONTENT CLOB 自动按字符串拉取）。 */
export async function openReadOnlySnapshot(signal) {
  signal?.throwIfAborted();
  const get = name => process.env[`AI_INDEX_${name}`];
  const user = get('ORACLE_USER'), password = get('ORACLE_PASSWORD'), connectString = get('ORACLE_CONNECT');
  if (!user || !password || !connectString) throw Error('ORACLE_CONFIG_REQUIRED');
  const module = await loadOracleDriver(root);
  signal?.throwIfAborted();
  const oracle = module.default ?? module;
  const connection = await oracle.getConnection({user,password,connectString});
  connection.callTimeout = 15000;
  const options = {outFormat:oracle.OUT_FORMAT_OBJECT,fetchTypeHandler:metadata => metadata.name === 'CONTENT' ? {type:oracle.STRING} : undefined};
  try {
    signal?.throwIfAborted();
    await connection.execute('SET TRANSACTION READ ONLY');
    signal?.throwIfAborted();
    return {connection,options};
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
}

/** 按 scope（public 或 group）执行 Oracle 数据源就绪探测并确保关闭连接。 */
export async function checkOracleSources({signal,scope} = {}) {
  const {connection,options} = await openReadOnlySnapshot(signal);
  try {
    if (scope === 'group') {
      const results = await checkSources(scopedGroupSources,connection,options,signal,true);
      return {ready:results.every(result => result.ok),results};
    }
    return await checkPublicSources(connection,options,signal);
  } finally {
    await connection.close();
  }
}

/** 打开单一只读事务快照并流式产出指定范围的全部索引源（公开范围先产出条款再产出数据库源），结束时释放连接。 */
export async function* oracleSnapshot({signal,scope} = {}) {
  const {connection,options} = await openReadOnlySnapshot(signal);
  try {
    if (scope === 'group') {
      yield* readSources(scopedGroupSources,connection,options,signal,true);
      return;
    }
    for await (const terms of publishedTerms(connection,options)) {
      signal?.throwIfAborted();
      yield terms;
    }
    yield* readPublicSources(connection, options, signal);
  } finally {
    await connection.close();
  }
}
