// 部署端点连通性与协议契约巡检脚本。
// 支持作为模块导入或命令行直接执行，并发检查 API 就绪探针、媒体静态资源、
// WebSocket 实时握手以及跨域场景下的 API CORS 预检，输出结构化 JSON 巡检报告。
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 单次 HTTP/WebSocket 探针的超时上限（毫秒）。
const timeoutMs = 5000;
// 跨域预检中客户端必须获得放行的请求头白名单，与前端 API 客户端保持一致。
const corsHeaders = [
  'authorization', 'content-type', 'x-request-id', 'x-client-platform',
  'x-device-fingerprint', 'x-device-info',
];

// 解析并校验端点基础 URL：仅允许指定协议，且禁止携带账密、查询串或片段，避免拼接污染。
function parseBase(value, protocols) {
  const base = new URL(value);
  if (!protocols.includes(base.protocol) || base.username || base.password || /[?#]/.test(value)) {
    throw new Error('Expected an endpoint base URL without credentials, query or fragment.');
  }
  return base;
}

// 在保留基础 URL 既有路径前缀的前提下安全拼接子路由，自动去除尾部多余斜杠。
function route(base, path) {
  const target = new URL(base);
  target.pathname = `${base.pathname.replace(/\/+$/, '')}${path}`;
  return target;
}

// 构造统一格式的探针失败结果。
function failed(status, reason) {
  return {ok:false, status, reason};
}

// 将非预期 HTTP 状态码归类为重定向、路由缺失或通用异常状态。
function unexpectedStatus(status) {
  if (status >= 300 && status < 400) return failed(status,'redirect');
  if (status === 404) return failed(status,'route-not-found');
  return failed(status,'unexpected-http-status');
}

// 探测 API 就绪端点（/api/ready）：校验状态码与 JSON 状态契约，防止反代错误页被误判为就绪。
async function apiStatus(url) {
  // 禁用自动跟随重定向，避免网关或站点跳转掩盖路由配置错误。
  const response = await fetch(url, {
    headers: {accept:'application/json'}, redirect:'manual', signal:AbortSignal.timeout(timeoutMs),
  });
  const {status} = response;
  if (status !== 200 && status !== 503) {
    // 提前取消响应流，释放底层连接资源。
    await response.body?.cancel();
    return unexpectedStatus(status);
  }
  // 限流读取响应体（上限 4096 字节），防止异常上游返回超大页面耗尽内存。
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 4096) return failed(status,'invalid-readiness-response');
    chunks.push(chunk);
  }
  try {
    // 严格核对状态码与语义字段配对：200 必须为 ready，503 必须为 unavailable。
    const readiness = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.status;
    if (status === 200 && readiness === 'ready') return {ok:true, status};
    if (status === 503 && readiness === 'unavailable') return failed(status,'backend-not-ready');
  } catch {}
  return failed(status,'invalid-readiness-response');
}

// 探测媒体存储静态端点（HEAD）：校验 PNG 类型、非空文件大小及跨域请求下的 CORS 放行头。
async function mediaStatus(url, origin) {
  const response = await fetch(url, {
    method:'HEAD', headers:origin ? {origin} : undefined, redirect:'manual', signal:AbortSignal.timeout(timeoutMs),
  });
  const {status} = response;
  if (status !== 200) return unexpectedStatus(status);
  const length = Number(response.headers.get('content-length'));
  const mime = response.headers.get('content-type')?.split(';',1)[0]?.trim().toLowerCase();
  const corsAllowed = !origin || origin === url.origin || response.headers.get('access-control-allow-origin') === origin;
  if (mime !== 'image/png' || !Number.isSafeInteger(length) || length <= 0) {
    return failed(status,'invalid-media-response');
  }
  return corsAllowed ? {ok:true, status} : failed(status,'media-cors-rejected');
}

// 探测跨域场景下的 API CORS 预检（OPTIONS）：验证允许来源、凭据开关、GET 方法及全量自定义请求头。
async function apiCors(url, origin) {
  const response = await fetch(url, {
    method:'OPTIONS', redirect:'manual', signal:AbortSignal.timeout(timeoutMs),
    headers:{origin, 'access-control-request-method':'GET', 'access-control-request-headers':corsHeaders.join(',')},
  });
  await response.body?.cancel();
  const {status} = response;
  if (![200,204].includes(status)) return unexpectedStatus(status);
  // 按逗号拆分响应头列表并忽略大小写，逐项核对方法与请求头放行情况。
  const includes = (key, value) => response.headers.get(key)?.toLowerCase().split(',').some(item => item.trim() === value);
  const allowed = response.headers.get('access-control-allow-origin') === origin &&
    response.headers.get('access-control-allow-credentials') === 'true' && includes('access-control-allow-methods','get') &&
    corsHeaders.every(value => includes('access-control-allow-headers',value));
  return allowed ? {ok:true, status} : failed(status,'api-cors-rejected');
}

// 探测实时 WebSocket 端点握手能力：发起 RFC 6455 升级请求并验证服务端响应契约。
function realtimeStatus(url, origin) {
  // 生成随机握手密钥并预计算符合 RFC 6455 的预期 Sec-WebSocket-Accept 摘要。
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve,reject) => {
    const probe = request(url, {
      signal:AbortSignal.timeout(timeoutMs),
      headers:{connection:'Upgrade', upgrade:'websocket', 'sec-websocket-key':key, 'sec-websocket-version':'13', ...(origin ? {origin} : {})},
    });
    probe.on('error',reject);
    // 升级成功时立即销毁底层连接，仅验证服务端返回的 accept 摘要是否合法。
    probe.on('upgrade',(response,socket) => {
      socket.destroy();
      const status = response.statusCode;
      resolve(response.headers['sec-websocket-accept'] === accept
        ? {ok:true, status}
        : failed(status,'invalid-realtime-response'));
    });
    // 若服务端未完成协议升级而是返回普通 HTTP 响应，则进入鉴权错误信封校验分支。
    probe.on('response',response => {
      const status = response.statusCode;
      if (status !== 401) {
        response.destroy();
        resolve(status === 200 ? failed(status,'invalid-realtime-response') : unexpectedStatus(status));
        return;
      }
      // Native implementations may reject missing credentials before upgrading.
      // Check the application error envelope rather than accepting a proxy's 401.
      // 原生后端可能在升级前拒绝无凭据握手：限流读取 JSON 错误信封，仅认可应用层未认证错误码 40101。
      const chunks = [];
      let size = 0;
      response.on('error',reject);
      response.on('data',chunk => {
        size += chunk.length;
        if (size > 4096) {
          resolve(failed(status,'invalid-realtime-response'));
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on('end',() => {
        let code;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          code = body?.code ?? body?.data?.code;
        } catch {}
        resolve(code === 40101 ? {ok:true, status} : failed(status,'invalid-realtime-response'));
      });
    });
    probe.end();
  });
}

// 并发执行全部部署端点巡检任务并汇总结果（media 与 realtime 缺省时回落到 api 基础地址）。
export async function checkDeploymentEndpoints({api, media, realtime, origin}) {
  const http = ['http:','https:'];
  const apiBase = parseBase(api,http);
  const mediaBase = media ? parseBase(media,http) : apiBase;
  // WebSocket 探针走 HTTP(S) 升级请求，因此将 ws/wss 协议映射为对应的 http/https。
  const wsBase = parseBase(realtime ?? api,[...http,'ws:','wss:']);
  wsBase.protocol = ['https:','wss:'].includes(wsBase.protocol) ? 'https:' : 'http:';
  wsBase.pathname = wsBase.pathname.replace(/\/+$/, '');
  // 若用户显式传入的实时地址已包含 /_ws 路径则直接使用，避免重复追加。
  const wsTarget = realtime && wsBase.pathname.endsWith('/_ws') ? wsBase : route(wsBase,'/_ws');
  if (origin && parseBase(origin,http).origin !== origin) throw new Error('Expected an exact browser origin without path.');
  const tasks = [
    ['api', () => apiStatus(route(apiBase,'/api/ready'))],
    ['media', () => mediaStatus(route(mediaBase,'/storage/default-avatar.png'),origin)],
    ['realtime', () => realtimeStatus(wsTarget,origin)],
  ];
  // 仅当浏览器 origin 与 API 不同源时，追加 CORS 预检探测。
  if (origin && origin !== apiBase.origin) tasks.push(['apiCors', () => apiCors(route(apiBase,'/api/v2/users/me'),origin)]);
  const results = await Promise.all(tasks.map(async ([name,run]) => {
    try { return [name,await run()]; }
    catch (error) {
      // 将超时异常与一般网络不可达错误区分开，便于定位网络或防火墙问题。
      const code = error.cause?.code ?? error.code;
      const timedOut = ['TimeoutError','AbortError'].includes(error.name) ||
        ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT'].includes(code);
      return [name,failed(null,timedOut ? 'request-timeout' : 'connection-failed')];
    }
  }));
  return {ok:results.every(([,result]) => result.ok), checks:Object.fromEntries(results)};
}

// 解析命令行成对参数（--api/--media/--realtime/--origin），拒绝未知、重复或缺失必填 --api 的调用。
function options(args) {
  const names = new Set(['api','media','realtime','origin']);
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const token = args[index];
    const name = token.slice(2);
    const value = args[index+1];
    if (!token.startsWith('--') || !names.has(name) || !value || Object.hasOwn(values,name)) return null;
    values[name] = value;
  }
  return values.api ? values : null;
}

// 仅在直接以 CLI 方式运行时解析参数并执行巡检；退出码 0=通过、1=探针失败、2=参数或 URL 非法。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = options(process.argv.slice(2));
  if (!input) {
    console.error('Usage: node scripts/check-deployment-endpoints.mjs --api BASE [--media BASE] [--realtime BASE] [--origin ORIGIN]');
    process.exitCode = 2;
  } else {
    try {
      const report = await checkDeploymentEndpoints(input);
      console.log(JSON.stringify(report));
      if (!report.ok) process.exitCode = 1;
    } catch {
      console.error('Invalid deployment endpoint or browser origin.');
      process.exitCode = 2;
    }
  }
}
