// 轻量级 S3 兼容存储底层传输与 AWS Signature V4 签名模块：
// 基于 Node.js 原生 http/https 与 crypto 实现配置强校验、路径样式请求签名、
// 分片直传预签名 URL 生成及带双层超时保护的流式请求发送；供 S3StorageProvider 与分片上传流程共用。
import { createHash, createHmac } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Readable } from 'node:stream';
import { StorageHttpError } from '../http';

type Method = 'PUT' | 'GET' | 'HEAD' | 'DELETE' | 'POST';
type Config = {endpoint: URL; bucket: string; region: string; accessKey: string; secretKey: string; sessionToken?: string};
// 空请求体的 SHA-256 十六进制摘要常量，用于 GET/HEAD/DELETE 等无载荷请求签名。
export const emptyPayloadHash = createHash('sha256').digest('hex');
const hmac = (key: string | Buffer, value: string) => createHmac('sha256',key).update(value).digest();

// 构造统一对外脱敏的 503 存储不可用错误，避免向调用方泄漏 S3 凭据、桶名或内部端点细节。
export function s3Unavailable(): StorageHttpError {
  return new StorageHttpError(503,'媒体存储暂不可用');
}

// 从 STORAGE_S3_* 环境变量解析并严格验证 S3 连接配置：
// 端点仅允许无凭据/无路径/无查询/无哈希的 http(s) 源地址，桶名、区域与密钥字符集须符合安全白名单。
export function configuration(): Config {
  const env = (key: string) => process.env[`STORAGE_S3_${key}`]?.trim() ?? '';
  const address=env('ENDPOINT'), bucket=env('BUCKET'), region=env('REGION'), accessKey=env('ACCESS_KEY'), secretKey=env('SECRET_KEY');
  const sessionToken=env('SESSION_TOKEN') || undefined;
  let endpoint: URL;
  try { endpoint = new URL(address); } catch { throw s3Unavailable(); }
  if (!['http:', 'https:'].includes(endpoint.protocol) || !endpoint.hostname || endpoint.pathname !== '/' ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9-]{1,63}$/.test(region) ||
      !/^[A-Za-z0-9_+=.@-]{1,128}$/.test(accessKey) || !/^[!-~]{1,512}$/.test(secretKey) ||
      (sessionToken && !/^[!-~]{1,8192}$/.test(sessionToken))) throw s3Unavailable();
  return {endpoint,bucket,region,accessKey,secretKey,sessionToken};
}

// 启动或探活阶段校验 S3 配置完整性的无返回值入口。
export function validateS3Configuration(): void {
  configuration();
}

// RFC 3986 / AWS SigV4 规范 URI 分段编码（额外转义 encodeURIComponent 未编码的 ! ' ( ) *）。
function escapeSegment(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g,ch=>`%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

// 按 AWS SigV4 规范四级派生签名密钥（date -> region -> s3 -> aws4_request）并计算最终十六进制签名。
function signature(config:Config, date:string, scope:string, canonical:string) {
  const key = hmac(hmac(hmac(hmac(`AWS4${config.secretKey}`,date.slice(0,8)),config.region),'s3'),'aws4_request');
  const hash = createHash('sha256').update(canonical).digest('hex');
  return hmac(key,`AWS4-HMAC-SHA256\n${date}\n${scope}\n${hash}`).toString('hex');
}

// 生成按编码后键值对字典序排列的规范查询字符串。
function queryString(params: Record<string,string>) {
  return Object.entries(params).map(([k,v])=>escapeSegment(k)+'='+escapeSegment(v)).sort().join('&');
}

// 构造路径样式（path-style）S3 对象请求路径：/<bucket>/<encoded-key>。
function objectPath(config:Config,key:string) {
  return `/${config.bucket}/${key.split('/').map(escapeSegment).join('/')}`;
}

// 生成单个分片的 SigV4 预签名 PUT URL（供客户端直传 S3）：
// 将 content-length 与 host 纳入签名头，确保客户端上传的分片字节数严格受限于服务端下发的分片计划。
export function presignPart(config:Config,key:string,uploadId:string,part:number,length:number,date:string,ttl:number) {
  const scope = date.slice(0,8)+'/'+config.region+'/s3/aws4_request';
  const query = queryString({
    'X-Amz-Algorithm':'AWS4-HMAC-SHA256','X-Amz-Credential':config.accessKey+'/'+scope,
    'X-Amz-Date':date,'X-Amz-Expires':String(ttl),'X-Amz-SignedHeaders':'content-length;host',
    ...(config.sessionToken ? {'X-Amz-Security-Token':config.sessionToken} : {}),
    partNumber:String(part),uploadId
  });
  const path = objectPath(config,key);
  const canonical = ['PUT',path,query,`content-length:${length}\nhost:${config.endpoint.host}\n`,'content-length;host','UNSIGNED-PAYLOAD'].join('\n');
  return config.endpoint.origin+path+'?'+query+'&X-Amz-Signature='+signature(config,date,scope,canonical);
}

// 为服务端直连 S3 的 HTTP 请求构造 SigV4 签名头与 Authorization 认证头。
function sign(config: Config, method: Method, path: string, query:string, digest: string, extra: Record<string,string>) {
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g,'');
  const day = date.slice(0,8);
  const headers: Record<string,string> = {
    ...extra,host:config.endpoint.host,'x-amz-content-sha256':digest,'x-amz-date':date,
  };
  if (config.sessionToken) headers['x-amz-security-token'] = config.sessionToken;
  const keys = Object.keys(headers).sort();
  const signed = keys.join(';');
  const canonical = keys.map(key=>`${key}:${headers[key]!.trim().replace(/[ \t]+/g,' ')}\n`).join('');
  const scope = `${day}/${config.region}/s3/aws4_request`;
  const mac = signature(config,date,scope,[method,path,query,canonical,signed,digest].join('\n'));
  return {...headers,authorization:`AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope},SignedHeaders=${signed},Signature=${mac}`};
}

// 向 S3 发送带 SigV4 签名的 HTTP/HTTPS 请求：
// 同时设置 30 秒 socket 空闲超时与 300 秒整次请求硬截止时间；流式上传时双向绑定错误/关闭销毁，
// 所有传输层故障统一收敛为 s3Unavailable() 抛出。
export async function requestS3(method: Method, key: string, {digest=emptyPayloadHash,headers={},body,params={}}: {
  digest?: string; headers?: Record<string,string>; body?: Readable; params?:Record<string,string>;
} = {}): Promise<IncomingMessage> {
  const config = configuration();
  const path = objectPath(config,key), query = queryString(params);
  const transport = config.endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve,reject)=>{
    const request = transport(config.endpoint,{method,path:path+(query?'?'+query:''),headers:sign(config,method,path,query,digest,headers)},resolve);
    const deadline = setTimeout(()=>request.destroy(s3Unavailable()),300000);
    deadline.unref();
    request.once('close',()=>clearTimeout(deadline));
    request.once('error',()=>reject(s3Unavailable()));
    request.setTimeout(30000,()=>request.destroy(s3Unavailable()));
    if (body) {
      body.once('error',()=>request.destroy(s3Unavailable()));
      request.once('close',()=>body.destroy());
      body.pipe(request);
    } else request.end();
  });
}
