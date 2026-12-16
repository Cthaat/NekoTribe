// 部署端点健康检查与 CORS 巡检脚本（既可作为模块导入，也可随 Web 发布包独立执行）。
// 并发验证 API 就绪探针、默认头像媒体存储、WebSocket 实时握手及跨源预检配置，
// 输出结构化 JSON 报告并以退出码区分通过（0）、探测失败（1）与参数错误（2）。

import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const timeoutMs = 5000;
// 跨源预检必须被后端显式放行的认证与客户端设备追踪请求头清单。
const corsHeaders = [
  'authorization', 'content-type', 'x-request-id', 'x-client-platform',
  'x-device-fingerprint', 'x-device-info',
];

// 解析并校验端点基址：仅允许指定协议，且禁止携带内嵌凭据、query 或 fragment。
function parseBase(value, protocols) {
  const base = new URL(value);
  if (!protocols.includes(base.protocol) || base.username || base.password || /[?#]/.test(value)) {
    throw new Error('Expected an endpoint base URL without credentials, query or fragment.');
  }
  return base;
}

// 保留基址原有子路径前缀并去除末尾多余斜杠后拼接目标探测路径。
function route(base, path) {
  const target = new URL(base);
  target.pathname = `${base.pathname.replace(/\/+$/, '')}${path}`;
  return target;
}

// 构造统一格式的单项探测失败结果。
function failed(status, reason) {
  return {ok:false, status, reason};
}

// 将非预期 HTTP 状态码归类为重定向、路由缺失或通用异常状态。
function unexpectedStatus(status) {
  if (status >= 300 && status < 400) return failed(status,'redirect');
  if (status === 404) return failed(status,'route-not-found');
  return failed(status,'unexpected-http-status');
}

// 探测 `/api/ready` 就绪接口：禁止自动重定向，限制响应体 4 KiB 内并严格校验状态字段。
async function apiStatus(url) {
  const response = await fetch(url, {
    headers: {accept:'application/json'}, redirect:'manual', signal:AbortSignal.timeout(timeoutMs),
  });
  const {status} = response;
  if (status !== 200 && status !== 503) {
    await response.body?.cancel();
    return unexpectedStatus(status);
  }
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

// 探测默认头像媒体端点：通过 HEAD 校验 200 状态、image/png 类型、非空长度及跨源 CORS 允许头。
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

// 对受保护 API 发起 OPTIONS 预检，确认精确回显 origin、允许凭据以及全部必需自定义头。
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

// 手动发起 RFC 6455 WebSocket 升级握手探测 `/_ws` 可达性，校验 Sec-WebSocket-Accept 摘要。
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
      // 原生后端可能在升级握手前直接拒绝未认证连接并返回 401；
      // 此处读取最多 4 KiB 响应体校验业务错误码 40101，避免误把反向代理返回的通用 401 当作服务正常。
      // Native implementations may reject missing credentials before upgrading.
      // Check the application error envelope rather than accepting a proxy's 401.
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

// 并发执行 API、媒体、实时通道及可选跨源 CORS 探测，汇总部署健康报告。
export async function checkDeploymentEndpoints({api, media, realtime, origin}) {
  const http = ['http:','https:'];
  const apiBase = parseBase(api,http);
  const mediaBase = media ? parseBase(media,http) : apiBase;
  const wsBase = parseBase(realtime ?? api,[...http,'ws:','wss:']);
  // Node.js http/https 客户端发起 Upgrade 请求需使用 http:/https: 协议；同时避免对已含 `/_ws` 的地址重复拼接。
  wsBase.protocol = ['https:','wss:'].includes(wsBase.protocol) ? 'https:' : 'http:';
  wsBase.pathname = wsBase.pathname.replace(/\/+$/, '');
  const wsTarget = realtime && wsBase.pathname.endsWith('/_ws') ? wsBase : route(wsBase,'/_ws');
  if (origin && parseBase(origin,http).origin !== origin) throw new Error('Expected an exact browser origin without path.');
  const tasks = [
    ['api', () => apiStatus(route(apiBase,'/api/ready'))],
    ['media', () => mediaStatus(route(mediaBase,'/storage/default-avatar.png'),origin)],
    ['realtime', () => realtimeStatus(wsTarget,origin)],
  ];
  // 仅当浏览器站点与 API 不同源时额外执行 API CORS 预检。
  if (origin && origin !== apiBase.origin) tasks.push(['apiCors', () => apiCors(route(apiBase,'/api/v2/users/me'),origin)]);
  const results = await Promise.all(tasks.map(async ([name,run]) => {
    try { return [name,await run()]; }
    catch (error) {
      // 将超时异常与底层网络连通失败分开标注，便于排查防火墙/DNS 与响应慢问题。
      const code = error.cause?.code ?? error.code;
      const timedOut = ['TimeoutError','AbortError'].includes(error.name) ||
        ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT'].includes(code);
      return [name,failed(null,timedOut ? 'request-timeout' : 'connection-failed')];
    }
  }));
  return {ok:results.every(([,result]) => result.ok), checks:Object.fromEntries(results)};
}

// 严格成对解析 CLI 选项，禁止未知参数、重复传参或缺失 `--api`。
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

// 直接作为 CLI 运行时解析参数、打印 JSON 检查结果并按状态设置退出码。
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
