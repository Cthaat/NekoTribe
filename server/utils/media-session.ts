import type oracledb from 'oracledb';
import { touchActiveSession } from './auth-session';
import { v2One, v2Unauthorized, v2Forbidden, v2Throw } from './v2';

export async function authorizeMediaSession(acquire:()=>Promise<oracledb.Connection>, claims:V2AuthPayload) {
  const db=await acquire().catch(()=>v2Throw(503,'服务暂不可用'));
  let denied=false;
  try {
    const binds={userId:claims.userId,sessionId:claims.sessionId!,accessJti:claims.jti!};
    const account=await v2One(db,`SELECT u.status,u.is_active FROM n_auth_sessions s JOIN n_users u ON u.user_id=s.user_id
      WHERE s.user_id=:userId AND s.session_id=:sessionId AND s.access_jti=:accessJti
      AND s.revoked_at IS NULL AND s.access_token_expires_at>CURRENT_TIMESTAMP`,binds)
      .catch(()=>v2Throw(503,'服务暂不可用'));
    if(!account) {denied=true; return v2Unauthorized();}
    if(account.STATUS!=='active' || Number(account.IS_ACTIVE)!==1) {denied=true; return v2Forbidden();}
    const active=await touchActiveSession(db,{userId:claims.userId,sessionId:claims.sessionId!,jti:claims.jti!})
      .catch(()=>v2Throw(503,'服务暂不可用'));
    if(!active) {denied=true; v2Unauthorized();}
  } finally {
    try { await db.close(); } catch { if (!denied) v2Throw(503,'服务暂不可用'); }
  }
}
