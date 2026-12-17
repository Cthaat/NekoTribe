/**
 * 知识库向量索引内部 HTTP 检索与就绪探测服务。
 * 提供 /internal/v1/knowledge/ready（可选 ?detail=1 附带守护状态）、/search（公开知识检索）
 * 与 /group-search（群组检索及基于能力头的受审批群组/知识文档检索），具备常量时间 Bearer 鉴权、
 * 8 并发限流、单请求 10 秒超时中止和共享单飞（single-flight）就绪检查机制。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { credential, readProfile, validGroupId, verificationText } from './config.mjs';
import { readJson, requestJson } from './http.mjs';
import { assertMatchingProbe, embed } from './embedding.mjs';
import { indexStore, indexStoreConnection } from './qdrant.mjs';
import { readWatchStatus } from './watch-status.mjs';
import { approvedGroupCapability, documentCapability, documentCapabilityHeader, documentId } from './group-doc-contract.mjs';

// 内部路由常量及用于常量时间令牌比对的 SHA-256 哈希工具
const endpoint = '/internal/v1/knowledge/search';
const groupEndpoint = '/internal/v1/knowledge/group-search';
const readinessEndpoint = '/internal/v1/knowledge/ready';
const hash = value => createHash('sha256').update(value).digest();

/** 输出禁止缓存的 JSON HTTP 响应（连接已销毁时静默跳过）。 */
function respond(response, status, payload) {
  if (response.destroyed) return;
  response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  response.end(JSON.stringify(payload));
}

/** 严格校验检索请求体：精确字段数、query 长度（<=256B 无控制字符）、limit（1..20）以及群组/查看者 ID。 */
function parseQuery(value, group, documents) {
  if (!value || Object.keys(value).length !== (documents ? 4 : group ? 3 : 2) ||
      (group && !validGroupId(value.group_id)) || (documents && (!documentId(value.group_id) || !documentId(value.viewer_id))) ||
      typeof value.query !== 'string' || !value.query.isWellFormed() ||
      !Number.isInteger(value.limit) || value.limit < 1 || value.limit > 20) throw Error('INVALID_QUERY');
  const query = value.query.trim();
  if (!query || Buffer.byteLength(query) > 256 || /[\u0000-\u001f\u007f]/.test(query)) throw Error('INVALID_QUERY');
  return {query,limit:value.limit,groupId:group ? value.group_id : undefined,viewerId:documents ? value.viewer_id : undefined};
}

/** 读取并校验内部服务 Bearer 鉴权令牌（要求至少 32 字节防弱口令）。 */
function serviceToken() {
  const token = credential(process.env.AI_INDEX_SERVICE_TOKEN);
  if (token.length < 32) throw Error('SERVICE_TOKEN_TOO_SHORT');
  return token;
}

/** 解析服务监听主机与端口（默认 127.0.0.1:3818）。 */
function listenAddress() {
  const port = Number(process.env.AI_INDEX_PORT ?? 3818);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('INVALID_PORT');
  return { host:process.env.AI_INDEX_HOST || '127.0.0.1', port };
}

/** 供 CLI health 子命令调用的就绪探针客户端：将通配监听地址转回环地址并校验 /ready 返回 ready=true。 */
export async function checkIndexReadiness() {
  const { host, port } = listenAddress();
  const address = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const authority = isIP(address) === 6 ? `[${address}]` : address;
  const url = new URL(`http://localhost:${port}${readinessEndpoint}`);
  url.hostname = authority;
  if (url.hostname !== authority.toLowerCase() && isIP(address) !== 6) throw Error('INVALID_HOST');
  const result = await requestJson(url,{headers:{authorization:`Bearer ${serviceToken()}`},timeout:5000,limit:256});
  if (result?.version !== 1 || result.ready !== true) throw Error('INDEX_RESPONSE_INVALID');
}

/**
 * 启动知识库索引内部 HTTP 检索服务。
 * 启动前校验 Qdrant 配置与既有激活文件格式（允许首次发布前激活文件尚不存在）；
 * 运行期按路由、鉴权、扩展能力头、并发限流与超时控制分发请求。
 */
export async function startIndexServer(activePath, groupActivePath = process.env.AI_INDEX_GROUP_ACTIVE_PROFILE) {
  const expected = hash(`Bearer ${serviceToken()}`);
  const { host, port } = listenAddress();
  // The first activation may be published while the server is already listening.
  indexStoreConnection();
  try {
    await readProfile(activePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  // 校验当前激活公共索引的封口标记与总点数是否完整（超时 4.5 秒）
  async function checkCompleteIndex() {
    const signal = AbortSignal.timeout(4500);
    const store = indexStore(await readProfile(activePath));
    const {points} = await store.checkMarker(signal);
    if (!await store.hasExpectedPoints(points,signal)) throw Error('INDEX_INCOMPLETE');
    return points;
  }

  // active 跟踪当前在途检索数（上限 8）；readiness 复用在途就绪探测防止探针风暴打满 Qdrant
  let active = 0;
  let readiness;
  const server = createServer({requestTimeout:12000,headersTimeout:5000,maxHeaderSize:8192}, async (request,response) => {
    const reject = (status,code) => {
      response.shouldKeepAlive = false;
      respond(response,status,{version:1,error:code});
    };
    const detail = request.url === readinessEndpoint + '?detail=1';
    const checkingReadiness = request.method === 'GET' && (request.url === readinessEndpoint || detail);
    const group = request.url === groupEndpoint;
    if (!checkingReadiness && (request.method !== 'POST' || (!group && request.url !== endpoint))) return reject(404,'not_found');
    // 使用定长哈希 + timingSafeEqual 防止令牌长度与逐字节时序侧信道
    const auth = request.headers.authorization ?? '';
    if (!timingSafeEqual(hash(auth),expected)) return reject(401,'unauthorized');
    // 就绪探测分支：合并并发探测请求，按需附带 watch-status 同步阶段详情
    if (checkingReadiness) {
      response.shouldKeepAlive = false;
      readiness ??= checkCompleteIndex().finally(() => { readiness = undefined; });
      try {
        const point_count = await readiness;
        const watch = detail ? await readWatchStatus(activePath).catch(() => undefined) : undefined;
        return respond(response,200,{version:1,ready:true,...(detail ? {status:{
          point_count,phase:watch?.phase ?? null,last_success_at:watch?.lastSuccessAt ?? null,next_at:watch?.nextAt ?? null
        }} : {})});
      } catch {
        return reject(503,'unavailable');
      }
    }
    // 解析可选能力头：仅 /group-search 允许声明群组文档或受审批群组能力
    const capability = request.headers[documentCapabilityHeader];
    const documents = group && capability === documentCapability;
    const approvedGroup = group && capability === approvedGroupCapability;
    if (capability !== undefined && !documents && !approvedGroup) return reject(400,'invalid_capability');
    if (active >= 8) return reject(429,'busy');
    active++;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    let bodyComplete = false;
    // 单请求硬超时 10 秒：触发中止信号，若请求体尚未读完则直接断开连接释放资源
    const timeout = setTimeout(()=>{
      cancel();
      if (!bodyComplete) request.destroy();
    },10000);
    response.once('close',cancel);
    const signal = controller.signal;
    try {
      let input;
      try {
        const contentType = request.headers['content-type']?.split(';',1)[0]?.trim().toLowerCase();
        if (contentType !== 'application/json') throw Error('INVALID_QUERY');
        input = parseQuery(await readJson(request.iterator({destroyOnReturn:false}),2048),group,documents || approvedGroup);
        bodyComplete = true;
      } catch {
        return reject(400,'invalid_query');
      }
      // 携带 B2.3 扩展能力头时按需加载受审批文档/群组检索实现
      if (documents) {
        const {searchGroupDocuments} = await import('./group-document-index.mjs');
        return respond(response,200,await searchGroupDocuments(input,signal));
      }
      if (approvedGroup) {
        const {searchApprovedGroup} = await import('./group-document-index.mjs');
        return respond(response,200,await searchApprovedGroup(input,signal,groupActivePath));
      }
      // 标准公共/群组检索链路：校验索引封口完整性 → 同批嵌入探针与查询并核对模型一致 → 向量检索并按请求头裁剪返回字段
      const snapshot = group ? await readProfile(groupActivePath,'group') : await readProfile(activePath);
      const store = indexStore(snapshot);
      const {points,vector:storedProbe} = await store.readEmbeddingMarker(signal);
      if (!await store.hasExpectedPoints(points,signal)) throw Error('INDEX_INCOMPLETE');
      const [probe,vector] = await embed(snapshot,[verificationText,input.query],{signal});
      assertMatchingProbe(snapshot,storedProbe,probe);
      const includeGroups = request.headers['x-neko-knowledge-group-sources'] === '1';
      const hits = group ? await store.searchGroup(vector,input.limit,signal,input.groupId)
        : await store.search(vector,input.limit,signal,{includeGroups});
      const candidates = request.headers['x-neko-knowledge-chunks'] === '1'
        ? hits : hits.map(({kind,id,version})=>({kind,id,version}));
      respond(response,200,{version:1,...(group ? {group_id:input.groupId} : {}),candidates});
    } catch {
      reject(503,'unavailable');
    } finally {
      clearTimeout(timeout);
      response.off('close',cancel);
      active--;
    }
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,host,()=>{
      server.off('error',reject);
      resolve();
    });
  });
  return server;
}
