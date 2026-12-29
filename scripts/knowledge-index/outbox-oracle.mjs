import { loadOracleDriver } from '../migrate-db.mjs';

const utc = 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';
const due = `((status='pending' AND next_attempt_at<=${utc}) OR (status='claimed' AND lease_until<=${utc}))`;
// Keep the exact Oracle timestamp as a fence. A JS Date would discard sub-millisecond precision.
const lease = "TO_CHAR(lease_until,'YYYYMMDDHH24MISSFF9')";
const owned = `event_id=:event_id AND status='claimed' AND attempt_count=:attempt_count
  AND ${lease}=:lease_token AND lease_until>${utc}`;
const fence = ({event_id,attempt_count,lease_token}) => ({event_id,attempt_count,lease_token});
const docs = `FROM n_group_knowledge_docs d JOIN n_groups g ON g.group_id=d.group_id
  WHERE d.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0`;

export async function openOracleOutboxStore() {
  const {AI_INDEX_ORACLE_USER:user,AI_INDEX_ORACLE_PASSWORD:password,AI_INDEX_ORACLE_CONNECT:connectString} = process.env;
  if (!user || !password || !connectString) throw Error('ORACLE_CONFIG_REQUIRED');
  const module = await loadOracleDriver();
  const oracle = module.default ?? module;
  const connection = await oracle.getConnection({user,password,connectString});
  connection.callTimeout = 15000;
  return oracleOutboxStore(connection,oracle);
}

// One connection per worker. No transaction or business row lock spans an HTTP call.
export function oracleOutboxStore(connection,oracle) {
  const options = {outFormat:oracle.OUT_FORMAT_OBJECT,
    fetchTypeHandler:column => column.name === 'CONTENT' ? {type:oracle.STRING} : undefined};
  const query = async (sql,binds={}) => (await connection.execute(sql,binds,options)).rows;
  const change = async (sql,binds) => (await connection.execute(sql,binds,{autoCommit:true})).rowsAffected === 1;

  return {
    async claim(leaseMs) {
      // Candidate reads may race. Only the conditional UPDATE grants a lease.
      const candidates = await query(`SELECT CAST(event_id AS VARCHAR2(128)) AS event_id
        FROM n_knowledge_index_outbox WHERE ${due}
        ORDER BY created_at,event_id FETCH FIRST 20 ROWS ONLY`);
      for (const {EVENT_ID:event_id} of candidates) {
        try {
          const {rowsAffected} = await connection.execute(`UPDATE n_knowledge_index_outbox SET status='claimed',
            attempt_count=attempt_count+1,lease_until=${utc}+NUMTODSINTERVAL(:lease_ms/1000,'SECOND'),
            updated_at=${utc} WHERE event_id=:event_id AND ${due}`,{event_id,lease_ms:leaseMs},{autoCommit:false});
          if (!rowsAffected) {
            await connection.rollback();
            continue;
          }
          const [row] = await query(`SELECT group_id,doc_id,revision,op,version_digest,attempt_count,
            ${lease} AS lease_token FROM n_knowledge_index_outbox WHERE event_id=:event_id AND status='claimed'`,{event_id});
          await connection.commit();
          return {event_id,group_id:row.GROUP_ID,doc_id:row.DOC_ID,revision:row.REVISION,
            op:row.OP,version_digest:row.VERSION_DIGEST,attempt_count:row.ATTEMPT_COUNT,lease_token:row.LEASE_TOKEN};
        } catch (error) {
          await connection.rollback();
          throw error;
        }
      }
      return null;
    },
    async owns(event) {
      return (await query(`SELECT 1 FROM n_knowledge_index_outbox WHERE ${owned}`,fence(event))).length === 1;
    },
    finish(event,{status,delayMs,errorCode}) {
      return change(`UPDATE n_knowledge_index_outbox SET status=:outcome,lease_until=NULL,
        last_error_code=:error_code,next_attempt_at=${utc}+NUMTODSINTERVAL(:delay_ms/1000,'SECOND'),
        updated_at=${utc} WHERE ${owned}`,{...fence(event),outcome:status,delay_ms:delayMs,error_code:errorCode});
    },
    replayDead(event_id) {
      return change(`UPDATE n_knowledge_index_outbox SET status='pending',attempt_count=0,
        lease_until=NULL,last_error_code=NULL,next_attempt_at=${utc},updated_at=${utc}
        WHERE event_id=:event_id AND status='dead'`,{event_id});
    },
    async getDocument(group_id,doc_id) {
      const [row] = await query(`SELECT d.revision,d.title,d.content ${docs} AND d.doc_id=:doc_id`,{group_id,doc_id});
      return row ? {revision:row.REVISION,title:row.TITLE,content:row.CONTENT} : null;
    },
    async listDocumentIds(group_id,after) {
      const rows = await query(`SELECT d.doc_id ${docs} AND d.doc_id>:after_id
        ORDER BY d.doc_id FETCH FIRST 100 ROWS ONLY`,{group_id,after_id:after});
      return rows.map(row=>row.DOC_ID);
    },
    async stats() {
      const [row] = await query(`SELECT backlog,dead,
        (EXTRACT(DAY FROM age)*86400+EXTRACT(HOUR FROM age)*3600+
         EXTRACT(MINUTE FROM age)*60+EXTRACT(SECOND FROM age))*1000 AS lag_ms
        FROM (SELECT COUNT(CASE WHEN status IN ('pending','claimed') THEN 1 END) AS backlog,
        COUNT(CASE WHEN status='dead' THEN 1 END) AS dead,
        ${utc}-MIN(CASE WHEN status IN ('pending','claimed') THEN created_at END) AS age
        FROM n_knowledge_index_outbox WHERE status IN ('pending','claimed','dead'))`);
      return {backlog:row.BACKLOG,dead:row.DEAD,lagMs:Math.max(0,Math.floor(row.LAG_MS ?? 0))};
    },
    close:()=>connection.close(),
  };
}
