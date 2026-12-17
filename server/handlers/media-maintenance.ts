// 媒体分片会话对账与普通媒体删除回收 Nitro 维护任务（`media:reconcile-expired`）。
// 职责：由运维在隔离实例手动触发，分三阶段执行：
// 1. 恢复普通媒体删除 Outbox 中待重试或租约过期的对象清理任务；
// 2. 清理已过期/已拒绝或超时的分片上传会话（先将库表状态推进至终态 `expired`，再中止 S3 分片并删暂存对象）；
// 3. 清理已删除资产对应且宽限期已过的 `complete` 墓碑会话（校验全部 B13 所有权元数据并通过 `If-Match: etag` 条件删除对象）。
import { defineTask } from 'nitropack/runtime';
import { getOracleConnection } from '../utils/oracle';
import { v2Rows, v2Execute } from '../utils/v2';
import { abortUpload, storeBinding, uploadKeys, type Scope } from '../storage/multipart-s3';
import { requestS3 } from '../storage/providers/s3-request';
import { requireFeatureSchema } from '../database/readiness';
import type { SchemaFeature } from '../database/schema.mjs';
import { ordinaryDeleteBacklog, recoverOrdinaryDeletes } from '../services/v2/media-delete-outbox';

// Operator-invoked on an isolated instance.
export default defineTask({
  meta:{name:'media:reconcile-expired',description:'Reconcile multipart uploads and ordinary media deletion'},
  async run() {
    const db=await getOracleConnection();
    let cleaned=0, pending=0;
    try {
      // 校验分片上传表结构已就绪，未安装时直接中止防止误操作
      await requireFeatureSchema(db,'media-multipart' as SchemaFeature);
      let ordinaryRecoveryFailed = false;
      // 优先尽力推进普通媒体删除 Outbox 回收；其失败仅记录标记，不阻塞后续分片会话清理
      await recoverOrdinaryDeletes(db).catch(() => { ordinaryRecoveryFailed = true; });
      // 阶段一：批量捞取最多 50 条已过期、已拒绝或超时的 `open` 分片上传会话
      const rows=await v2Rows(db,`SELECT upload_id,owner_id,media_id,access_scope,staging_key,store_id,provider_upload_id
        FROM n_media_upload_sessions WHERE state IN ('expired','rejected') OR
        (state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP))
        ORDER BY expires_at FETCH FIRST 50 ROWS ONLY`);
      for(const s of rows) {
        const id=String(s.UPLOAD_ID);
        try {
          // 校验当前部署绑定与会话落库的 `store_id` 一致，并重算暂存键防止数据库脏键导致跨路径误删
          const store=storeBinding(String(s.STORE_ID));
          const keys=uploadKeys(Number(s.OWNER_ID),Number(s.MEDIA_ID),id,String(s.ACCESS_SCOPE) as Scope);
          if(keys.staging!==s.STAGING_KEY || !s.PROVIDER_UPLOAD_ID) {pending++; continue;}
          // Commit before external cleanup; only terminal states can proceed.
          // 先通过条件 UPDATE 将会话持久化置为终态 `expired`；若行已被并发 `complete` 抢占则跳过
          const changed=await v2Execute(db,`UPDATE n_media_upload_sessions SET state='expired' WHERE upload_id=:id AND
            (state IN ('expired','rejected') OR (state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)))`,{id});
          if(changed!==1) continue;
          // 每次外呼 S3 前复核存储绑定，随后中止未合片的分片上传并清理暂存对象
          storeBinding(store);
          await abortUpload(keys.staging,String(s.PROVIDER_UPLOAD_ID));
          storeBinding(store);
          const res=await requestS3('DELETE',keys.staging);
          res.resume();
          if(res.statusCode!==204 && res.statusCode!==404) {pending++; continue;}
          await v2Execute(db,"DELETE FROM n_media_upload_sessions WHERE upload_id=:id AND state='expired'",{id});
          cleaned++;
        } catch { pending++; }
      }
      // After asset deletion the retained receipt is the durable owner of the
      // immutable namespace. Never interpret a missing reply to commit as deletion.
      // 阶段二：清理对应 `n_media_assets` 已不存在且超过 `expires_at + 1 DAY` 宽限期的 `complete` 墓碑会话
      const tombstones=await v2Rows(db,`SELECT s.* FROM n_media_upload_sessions s WHERE state='complete'
        AND expires_at + INTERVAL '1' DAY <= SYS_EXTRACT_UTC(SYSTIMESTAMP)
        AND NOT EXISTS (SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id)
        ORDER BY expires_at FETCH FIRST 50 ROWS ONLY`);
      for (const row of tombstones) {
        const id=String(row.UPLOAD_ID),scope=String(row.ACCESS_SCOPE) as Scope;
        try {
          const store=storeBinding(String(row.STORE_ID));
          const keys=uploadKeys(Number(row.OWNER_ID),Number(row.MEDIA_ID),id,scope);
          if(keys.staging!==row.STAGING_KEY) {pending++; continue;}
          // 公开媒体含原图及缩略图/中图变体，私有作用域仅存在原图
          for (const role of scope==='public'?['original','thumb','medium']:['original']) {
            const key=role==='original'?keys.original:keys.prefix+role+'.jpg';
            storeBinding(store);
            const head=await requestS3('HEAD',key);
            head.resume();
            if(head.statusCode===404) continue;
            const h=head.headers;
            // 严格核对 B13 元数据指纹（upload_id、源 SHA-256、角色、变体变换版本）及 ETag，防止误删非本会话对象
            if(head.statusCode!==200 || h['x-amz-meta-b13-upload-id']!==id ||
              h['x-amz-meta-b13-source-sha256']!==row.EXPECTED_SHA256 || h['x-amz-meta-b13-role']!==role ||
              !h.etag || (role!=='original' && h['x-amz-meta-b13-transform']!=='jpeg-v1')) throw new Error();
            storeBinding(store);
            // 通过 `If-Match` 条件删除确保 HEAD 校验与 DELETE 之间对象未被替换
            const removed=await requestS3('DELETE',key,{headers:{'if-match':h.etag}});
            removed.resume();
            if(removed.statusCode!==204 && removed.statusCode!==404) throw new Error();
          }
          // 同步清理可能残留的暂存键后，再次确认资产仍不存在再删除墓碑记录
          storeBinding(store);
          const stage=await requestS3('DELETE',keys.staging);
          stage.resume();
          if(stage.statusCode!==204 && stage.statusCode!==404) throw new Error();
          await v2Execute(db,`DELETE FROM n_media_upload_sessions s WHERE upload_id=:id AND state='complete'
            AND NOT EXISTS (SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id)`,{id});
          cleaned++;
        } catch { pending++; }
      }
      // 汇总当前普通媒体删除 Outbox 剩余积压，供运维观测与告警
      const ordinaryBacklog = await ordinaryDeleteBacklog(db).catch(() => null);
      return {result:{cleaned,pending,ordinaryBacklog,ordinaryRecoveryFailed}};
    } finally { await db.close(); }
  }
});
