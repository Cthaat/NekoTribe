// 本脚本用于校验已部署后端的对外端点可用性与协议契约，支持模块导入（checkDeploymentEndpoints）和独立 CLI 运行。
// 并发探测 /api/ready 就绪状态、默认头像静态资源、/_ws 实时 WebSocket 握手，以及跨源场景下的 /api/v2/users/me CORS 预检。
// 上游被原生发布包（由 package-native.mjs 打包）与部署验收流程调用；CLI 退出码：0 全部通过，1 探测失败，2 参数/URL 非法。
// 核心不变量：禁止跟随重定向且每项强制 5 秒超时；实时探针严格区分后端应用级 401（业务码 40101）与代理层未授权响应。
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 单项网络探针超时毫秒数与跨源预检必须放行的客户端请求头白名单。
const timeoutMs = 5000;
const corsHeaders = [
  'authorization', 'content-type', 'x-request-id', 'x-client-platform',
  'x-device-fingerprint', 'x-device-info',
];

// 解析并校验基础端点 URL：仅接受指定协议集合，禁止携带用户名密码、查询串或锚点。
function parseBase(value, protocols) {
  const base = new URL(value);
  if (!protocols.includes(base.protocol) || base.username || base.password || /[?#]/.test(value)) {
    throw new Error('Expected an endpoint base URL without credentials, query or fragment.');
  }
  return base;
}

// 规范去除基址路径尾部斜杠后拼接探测子路径，避免产生双斜杠路径。
function route(base, path) {
  const target = new URL(base);
  target.pathname = `${base.pathname.replace(/\/+$/, '')}${path}`;
  return target;
}

// 构造统一的单项探测失败结果对象。
function failed(status, reason) {
  return {ok:false, status, reason};
}

// 将非预期 HTTP 状态码归类为 redirect、route-not-found 或通用 unexpected-http-status。
function unexpectedStatus(status) {
  if (status >= 300 && status < 400) return failed(status,'redirect');
  if (status === 404) return failed(status,'route-not-found');
  return failed(status,'unexpected-http-status');
}

// 探测 /api/ready 就绪端点：流式读取至多 4096 字节 JSON，仅认可 200+ready，并将 503+unavailable 精确归类为未就绪。
async function apiStatus(url) {
  const response = await fetch(url, {
    headers: {accept:'application/json'}, redirect:'manual', signal:AbortSignal.timeout(timeoutMs),
  });
  const {status} = response;
  if (status !== 200 && status !== 503) {
    await response.body?.cancel();
    return unexpectedStatus(status);
  }
  // 限制响应体体积上限，防止异常代理返回超大错误页拖垮探针内存。
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 4096) return failed(status,'invalid-readiness-response');
    chunks.push(chunk);
  }
  try {
    const readiness = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.status;
    if (status === 200 && readiness === 'ready') return {ok:true, status};
    if (status === 503 && readiness === 'unavailable') return failed(status,'backend-not-ready');
  } catch {}
  return failed(status,'invalid-readiness-response');
}

// 通过 HEAD 探测静态媒体端点（默认头像 PNG），校验 MIME 类型、正整数内容长度及跨源 CORS 允许头。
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

// 跨源部署场景下发送 OPTIONS 预检请求，核实后端对目标 origin 放行凭据、GET 方法及完整自定义请求头集合。
async function apiCors(url, origin) {
  const response = await fetch(url, {
    method:'OPTIONS', redirect:'manual', signal:AbortSignal.timeout(timeoutMs),
    headers:{origin, 'access-control-request-method':'GET', 'access-control-request-headers':corsHeaders.join(',')},
  });
  await response.body?.cancel();
  const {status} = response;
  if (![200,204].includes(status)) return unexpectedStatus(status);
  const includes = (key, value) => response.headers.get(key)?.toLowerCase().split(',').some(item => item.trim() === value);
  const allowed = response.headers.get('access-control-allow-origin') === origin &&
    response.headers.get('access-control-allow-credentials') === 'true' && includes('access-control-allow-methods','get') &&
    corsHeaders.every(value => includes('access-control-allow-headers',value));
  return allowed ? {ok:true, status} : failed(status,'api-cors-rejected');
}

// 手动发起 RFC 6455 WebSocket 升级探测，兼容两种健康形态：
// 1）直接完成 101 升级且 sec-websocket-accept 摘要匹配；
// 2）原生后端在握手前拒绝匿名连接返回 401 且 JSON 业务码为 40101。
function realtimeStatus(url, origin) {
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve,reject) => {
    const probe = request(url, {
      signal:AbortSignal.timeout(timeoutMs),
      headers:{connection:'Upgrade', upgrade:'websocket', 'sec-websocket-key':key, 'sec-websocket-version':'13', ...(origin ? {origin} : {})},
    });
    probe.on('error',reject);
    probe.on('upgrade',(response,socket) => {
      // 握手校验完毕立即销毁底层套接字，避免遗留空闲半开连接。
      socket.destroy();
      const status = response.statusCode;
      resolve(response.headers['sec-websocket-accept'] === accept
        ? {ok:true, status}
        : failed(status,'invalid-realtime-response'));
    });
    probe.on('response',response => {
      const status = response.statusCode;
      if (status !== 401) {
        response.destroy();
        resolve(status === 200 ? failed(status,'invalid-realtime-response') : unexpectedStatus(status));
        return;
      }
      // Native implementations may reject missing credentials before upgrading.
      // Check the application error envelope rather than accepting a proxy's 401.
      // 原生后端可在升级前直接拦截缺少凭据的握手请求；读取应用级 JSON 错误体并核验业务码 40101，防止误放行反向代理的 401。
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

// 聚合执行部署端点探测：自动推导缺省 media/realtime 基址、将 ws/wss 转换为底层 http/https 握手协议并补全 /_ws，
// 仅当提供跨源 origin 时额外追加 apiCors 预检；并发汇总结果并将底层异常归类为超时或连接失败。
export async function checkDeploymentEndpoints({api, media, realtime, origin}) {
  const http = ['http:','https:'];
  const apiBase = parseBase(api,http);
  const mediaBase = media ? parseBase(media,http) : apiBase;
  const wsBase = parseBase(realtime ?? api,[...http,'ws:','wss:']);
  wsBase.protocol = ['https:','wss:'].includes(wsBase.protocol) ? 'https:' : 'http:';
  wsBase.pathname = wsBase.pathname.replace(/\/+$/, '');
  const wsTarget = realtime && wsBase.pathname.endsWith('/_ws') ? wsBase : route(wsBase,'/_ws');
  // origin 必须是纯协议+主机+可选端口的精确浏览器源，不允许附带路径。
  if (origin && parseBase(origin,http).origin !== origin) throw new Error('Expected an exact browser origin without path.');
  const tasks = [
    ['api', () => apiStatus(route(apiBase,'/api/ready'))],
    ['media', () => mediaStatus(route(mediaBase,'/storage/default-avatar.png'),origin)],
    ['realtime', () => realtimeStatus(wsTarget,origin)],
  ];
  if (origin && origin !== apiBase.origin) tasks.push(['apiCors', () => apiCors(route(apiBase,'/api/v2/users/me'),origin)]);
  const results = await Promise.all(tasks.map(async ([name,run]) => {
    try { return [name,await run()]; }
    catch (error) {
      const code = error.cause?.code ?? error.code;
      const timedOut = ['TimeoutError','AbortError'].includes(error.name) ||
        ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT'].includes(code);
      return [name,failed(null,timedOut ? 'request-timeout' : 'connection-failed')];
    }
  }));
  return {ok:results.every(([,result]) => result.ok), checks:Object.fromEntries(results)};
}

// 解析成对命令行参数（--api/--media/--realtime/--origin），拒绝未知项、重复项、缺值及缺失必填 --api。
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

// 仅在作为主脚本直接运行时解析 CLI 参数并输出 JSON 报告；退出码 2 表示入参非法，1 表示至少一项检查未通过。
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
