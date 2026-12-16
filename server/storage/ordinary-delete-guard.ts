// 普通托管媒体删除守卫客户端：通过部署侧本地 IPC（Unix Socket / Windows Named Pipe）
// 与删除守卫服务通信，在删除前获取对象所有权身份证明（reserveObject），并在持租约重放时执行
// 带版本读屏障校验的条件删除（deleteIfOwned），避免误删复用对象或暴露历史版本。
import { request } from 'node:http';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { StorageHttpError } from './http';
import { getStorageConfig } from './config';
import { configuration } from './providers/s3-request';

// 存储后端类型、对象角色及参与守卫核验的六元组坐标。
export type StoreKind = 'local' | 's3';
export type ObjectRole = 'original' | 'thumb' | 'medium';
export type ObjectTuple = {
  store_kind: StoreKind; store_id: string; object_key: string;
  owner_id: number; media_id: number; object_role: ObjectRole;
};
// 对象身份证明：S3 后端可使用版本 ID（s3-version），本地或栅栏场景使用内容 SHA-256（fenced-sha256）。
export type ObjectIdentity = {identity_kind: 's3-version' | 'fenced-sha256'; identity_value: string};
export const unavailable = () => new StorageHttpError(503,'媒体存储暂不可用');
// 内部异常：表示守卫地址非法、实例绑定不匹配或响应无法采信，调用方需保守挂起（held）。
class GuardUnknown extends Error {}

// 解析并校验当前节点的存储后端类型及唯一实例 ID（STORAGE_S3_STORE_ID / STORAGE_LOCAL_STORE_ID）。
export function binding(): {store_kind: StoreKind; store_id: string} {
  const kind = process.env.STORAGE_TYPE ?? 'local';
  if (kind !== 'local' && kind !== 's3') throw unavailable();
  const id = process.env[kind === 's3' ? 'STORAGE_S3_STORE_ID' : 'STORAGE_LOCAL_STORE_ID'];
  if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || id.trim() !== id) throw unavailable();
  return {store_kind: kind, store_id: id};
}

// 校验并构造强类型对象身份证明；拒绝越长值、非 64 位小写 hex 摘要以及无效/含控制字符的 S3 版本号。
export function identity(kind: StoreKind, tag: unknown, value: unknown): ObjectIdentity | null {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 1024) return null;
  if (tag === 'fenced-sha256' && /^[0-9a-f]{64}$/.test(value) && value.length === 64)
    return {identity_kind: tag, identity_value: value};
  if (tag === 's3-version' && kind === 's3' && value !== 'null' && !/[\x00-\x1f\x7f]/.test(value))
    return {identity_kind: tag, identity_value: value};
  return null;
}

// Trusted, deployment-owned local IPC. It must cover all publishers and
// recovery workers, including peers; an ordinary filesystem or S3 HEAD is
// deliberately insufficient. No part of this address comes from HTTP input.
// 向本地删除守卫 IPC 端点发起 JSON POST：
// 校验本地套接字/命名管道路径（拒绝 UNC 远程共享路径）、附带物理存储命名空间指纹（dev/ino 或 endpoint/bucket），
// 并在 5 秒超时、8KB 响应上限内校验 request_id 回显与 witness 见证字段。
async function guard(op: 'reserve'|'delete-if-owned', tuple: ObjectTuple, extra: object) {
  const socketPath = process.env.NEKO_MEDIA_DELETE_GUARD_SOCKET;
  if (!socketPath || !(isAbsolute(socketPath) || socketPath.startsWith('\\\\.\\pipe\\')) ||
      (socketPath.startsWith('\\\\') && !socketPath.startsWith('\\\\.\\pipe\\'))) throw new GuardUnknown();
  const requestId = randomUUID();
  const configured = binding();
  if (configured.store_id !== tuple.store_id || configured.store_kind !== tuple.store_kind) throw new GuardUnknown();
  // 收集当前实例实际挂载的底层存储命名空间指纹，防止不同卷或不同桶误共用同一 store_id。
  let namespace: {root:string;device:string;inode:string} | {endpoint:string;bucket:string};
  if (configured.store_kind === 'local') {
    const root = await realpath(getStorageConfig().rootPath).catch(()=>{throw new GuardUnknown();});
    const volume = await stat(root,{bigint:true}).catch(()=>{throw new GuardUnknown();});
    if (!volume.isDirectory()) throw new GuardUnknown();
    namespace = {root, device:String(volume.dev), inode:String(volume.ino)};
  } else {
    const {endpoint,bucket} = configuration();
    namespace = {endpoint:endpoint.origin,bucket};
  }
  const body = JSON.stringify({op, request_id: requestId, ...tuple, ...extra, namespace});
  const result = await new Promise<Buffer>((resolve,reject) => {
    const req = request({socketPath, path:'/v1/ordinary-delete', method:'POST', agent:false,
      headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}}, res => {
      const bytes: Buffer[] = [];
      let size = 0;
      res.on('data',(chunk:Buffer) => {
        size += chunk.length;
        if (size > 8192) req.destroy(unavailable());
        else bytes.push(chunk);
      });
      res.on('error',reject);
      res.on('end',()=>res.statusCode === 200 && size <= 8192 ? resolve(Buffer.concat(bytes)) : reject(unavailable()));
    });
    const deadline = setTimeout(()=>req.destroy(unavailable()),5000);
    deadline.unref();
    req.once('close',()=>clearTimeout(deadline));
    req.once('error',reject);
    req.end(body);
  });
  let response: unknown;
  try { response=JSON.parse(result.toString('utf8')); } catch { throw new GuardUnknown(); }
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw new GuardUnknown();
  const r = response as Record<string,unknown>;
  if (r.request_id !== requestId || typeof r.witness !== 'string' || !r.witness.trim()) throw new GuardUnknown();
  return r;
}

// 登记并保留待删对象的所有权身份证明：要求守卫返回 proven 且 S3 版本模式具备历史版本保护。
export async function reserveObject(tuple: ObjectTuple, historicalUrl?: string) {
  const hint = historicalUrl ? {historical_url:historicalUrl} : {};
  const actual = await guard('reserve',tuple,hint).catch(()=>{throw unavailable();});
  const proof = identity(tuple.store_kind, actual.identity_kind, actual.identity_value);
  if (actual.result !== 'proven' || !proof ||
      (proof.identity_kind==='s3-version' && actual.prior_versions_protected!==true)) throw unavailable();
  return proof;
}

// 在给定租约纪元（epoch）下执行条件删除：
// 返回 'done' 表示确认安全删除或已不存在；'pending' 表示可重试临时故障；'held' 表示归属存疑、
// 纪元不匹配或 S3 历史版本未隐藏，需暂停清理等待人工或后续核查。
export async function deleteIfOwned(tuple: ObjectTuple, proof: ObjectIdentity, epoch: number): Promise<'pending'|'held'|'done'> {
  let actual: Record<string,unknown>;
  try { actual=await guard('delete-if-owned',tuple,{...proof,lease_epoch:epoch}); }
  catch (error) { if (error instanceof GuardUnknown) return 'held'; throw error; }
  if (actual.lease_epoch !== epoch) return 'held';
  switch (actual.result) {
    case 'removed': case 'already-absent':
      // Without a durable read barrier deleting the latest version could
      // expose an older version through ordinary GET, HEAD, Range or a CDN.
      // S3 版本删除后必须确认历史版本已被持久读屏障隐藏，否则挂起避免回退暴露旧内容。
      if (proof.identity_kind==='s3-version' && actual.prior_versions_hidden!==true) return 'held';
      return 'done';
    case 'changed/shared': case 'unknown': return 'held';
    case 'transient': return 'pending';
    default: return 'held';
  }
}
