import { defineTask } from 'nitropack/runtime';
import { getOracleConnection } from '../utils/oracle';
import { v2Rows, v2Execute } from '../utils/v2';
import { abortUpload, storeBinding, uploadKeys, type Scope } from '../storage/multipart-s3';
import { requestS3 } from '../storage/providers/s3-request';
import { requireFeatureSchema } from '../database/readiness';
import type { SchemaFeature } from '../database/schema.mjs';

// Operator-invoked on an isolated instance; never expire verifying or purge a final object here.
export default defineTask({
  meta:{name:'media:reconcile-expired',description:'Reconcile up to 50 abandoned multipart uploads'},
  async run() {
    const db=await getOracleConnection();
    let cleaned=0, pending=0;
    try {
      await requireFeatureSchema(db,'media-multipart' as SchemaFeature);
      const rows=await v2Rows(db,`SELECT upload_id,owner_id,media_id,access_scope,staging_key,store_id,provider_upload_id
        FROM n_media_upload_sessions WHERE state IN ('expired','rejected') OR
        (state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP))
        ORDER BY expires_at FETCH FIRST 50 ROWS ONLY`);
      for(const s of rows) {
        const id=String(s.UPLOAD_ID);
        try {
          const store=storeBinding(String(s.STORE_ID));
          const keys=uploadKeys(Number(s.OWNER_ID),Number(s.MEDIA_ID),id,String(s.ACCESS_SCOPE) as Scope);
          if(keys.staging!==s.STAGING_KEY || !s.PROVIDER_UPLOAD_ID) {pending++; continue;}
          // Commit before external cleanup; only terminal states can proceed.
          const changed=await v2Execute(db,`UPDATE n_media_upload_sessions SET state='expired' WHERE upload_id=:id AND
            (state IN ('expired','rejected') OR (state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)))`,{id});
          if(changed!==1) continue;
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
      return {result:{cleaned,pending}};
    } finally { await db.close(); }
  }
});
