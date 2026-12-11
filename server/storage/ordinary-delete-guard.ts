import { request } from 'node:http';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { StorageHttpError } from './http';
import { getStorageConfig } from './config';
import { configuration } from './providers/s3-request';

export type StoreKind = 'local' | 's3';
export type ObjectRole = 'original' | 'thumb' | 'medium';
export type ObjectTuple = {
  store_kind: StoreKind; store_id: string; object_key: string;
  owner_id: number; media_id: number; object_role: ObjectRole;
};
export type ObjectIdentity = {identity_kind: 's3-version' | 'fenced-sha256'; identity_value: string};
export const unavailable = () => new StorageHttpError(503,'媒体存储暂不可用');
class GuardUnknown extends Error {}

export function binding(): {store_kind: StoreKind; store_id: string} {
  const kind = process.env.STORAGE_TYPE ?? 'local';
  if (kind !== 'local' && kind !== 's3') throw unavailable();
  const id = process.env[kind === 's3' ? 'STORAGE_S3_STORE_ID' : 'STORAGE_LOCAL_STORE_ID'];
  if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || id.trim() !== id) throw unavailable();
  return {store_kind: kind, store_id: id};
}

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
async function guard(op: 'reserve'|'delete-if-owned', tuple: ObjectTuple, extra: object) {
  const socketPath = process.env.NEKO_MEDIA_DELETE_GUARD_SOCKET;
  if (!socketPath || !(isAbsolute(socketPath) || socketPath.startsWith('\\\\.\\pipe\\')) ||
      (socketPath.startsWith('\\\\') && !socketPath.startsWith('\\\\.\\pipe\\'))) throw new GuardUnknown();
  const requestId = randomUUID();
  const configured = binding();
  if (configured.store_id !== tuple.store_id || configured.store_kind !== tuple.store_kind) throw new GuardUnknown();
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

export async function reserveObject(tuple: ObjectTuple, historicalUrl?: string) {
  const hint = historicalUrl ? {historical_url:historicalUrl} : {};
  const actual = await guard('reserve',tuple,hint).catch(()=>{throw unavailable();});
  const proof = identity(tuple.store_kind, actual.identity_kind, actual.identity_value);
  if (actual.result !== 'proven' || !proof ||
      (proof.identity_kind==='s3-version' && actual.prior_versions_protected!==true)) throw unavailable();
  return proof;
}

export async function deleteIfOwned(tuple: ObjectTuple, proof: ObjectIdentity, epoch: number): Promise<'pending'|'held'|'done'> {
  let actual: Record<string,unknown>;
  try { actual=await guard('delete-if-owned',tuple,{...proof,lease_epoch:epoch}); }
  catch (error) { if (error instanceof GuardUnknown) return 'held'; throw error; }
  if (actual.lease_epoch !== epoch) return 'held';
  switch (actual.result) {
    case 'removed': case 'already-absent':
      // Without a durable read barrier deleting the latest version could
      // expose an older version through ordinary GET, HEAD, Range or a CDN.
      if (proof.identity_kind==='s3-version' && actual.prior_versions_hidden!==true) return 'held';
      return 'done';
    case 'changed/shared': case 'unknown': return 'held';
    case 'transient': return 'pending';
    default: return 'held';
  }
}
