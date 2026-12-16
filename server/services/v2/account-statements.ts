/**
 * 账号处置声明与申诉服务（v2）。
 * 提供当前用户处置记录的分页查询、动作状态变更（如已读/确认）及申诉提交，
 * 所有 SQL 模板、合法动作映射和申诉长度限制均来自 `specifications/requirements/account-statements.json`。
 * 写操作统一在显式事务中执行，且严格按当前用户所有权隔离数据。
 */
import { getRouterParam, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/account-statements.json';
import {
  v2Auth, v2BadRequest, v2Body, v2Conflict, v2Execute, v2NotFound, v2Ok,
  v2One, v2Page, v2PageMeta, v2QueryString, v2Rows, v2ServerError, v2String
} from '~/server/utils/v2';

/**
 * 标记响应禁止缓存并返回当前认证用户 ID。
 */
function owner(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2Auth(event).userId;
}

/**
 * 解析并校验路径参数 `id` 为正安全整数，与当前用户 ID 组合成防越权的操作作用域。
 */
function target(event: H3Event) {
  const user_id = owner(event);
  const raw = getRouterParam(event, 'id', { decode: true }) ?? '';
  const statement_id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(statement_id)) v2BadRequest('id 参数错误');
  return { user_id, statement_id };
}

/**
 * 读取列表筛选参数，将 `'all'` 或空字符串归一为 `null` 以在 SQL 中跳过对应过滤。
 */
function filter(event: H3Event, key: 'status' | 'type') {
  const value = v2QueryString(event, key);
  return value === 'all' || value === '' ? null : value;
}

/**
 * 分页查询当前用户的账号处置声明列表，支持按状态（`status`）与类型（`type`）筛选。
 */
export async function v2ListAccountStatements(event: H3Event, connection: Connection): Promise<V2Response<V2AccountStatement[]>> {
  const user_id = owner(event);
  const page = v2Page(event);
  const rows = await v2Rows(connection, contract.sql.list, {
    user_id, status: filter(event, 'status'), statement_type: filter(event, 'type'),
    start_row: page.start, end_row: page.end
  });
  // 左连接分页在空页时可能返回带 TOTAL 的占位行，过滤掉无有效 statement_id 的行
  const data = rows.filter(row => Number(row.STATEMENT_ID) > 0).map(row => ({
    statement_id: Number(row.STATEMENT_ID),
    type: v2String(row.STATEMENT_TYPE),
    title: v2String(row.TITLE),
    message: v2String(row.MESSAGE),
    policy_code: v2String(row.POLICY_CODE),
    status: v2String(row.STATUS),
    created_at: v2String(row.CREATED_AT),
    updated_at: v2String(row.UPDATED_AT)
  }));
  return v2Ok(data, 'success', v2PageMeta(page.page, page.page_size, Number(rows[0]?.TOTAL ?? 0)));
}

/**
 * 在显式 Oracle 事务中执行写逻辑：成功则提交，失败时先回滚再重抛原错误；
 * 若回滚本身异常则直接上抛 500，避免连接停留在未决事务状态。
 */
async function inTransaction<T>(connection: Connection, write: () => Promise<T>): Promise<T> {
  try {
    const result = await write();
    await connection.commit();
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}

/**
 * 在当前事务内更新指定处置记录的状态（不自动提交），并严格断言受影响行数为 1。
 */
async function update(connection: Connection, scope: ReturnType<typeof target>, status: string) {
  const count = await v2Execute(connection, contract.sql.update, { ...scope, status }, false);
  if (count === 0) v2NotFound('处置记录不存在');
  if (count !== 1) v2ServerError();
}

/**
 * 按契约白名单动作更新当前用户某条处置记录的状态，并在同一事务内回读最新状态返回。
 */
export async function v2PatchAccountStatement(event: H3Event, connection: Connection): Promise<V2Response<V2StatementStatusData>> {
  const scope = target(event);
  const { action } = await v2Body(event);
  const key = typeof action === 'string' ? action.trim() : '';
  // 仅允许契约中声明的自有属性动作，防止原型链键名绕过
  if (!Object.hasOwn(contract.actions, key)) v2BadRequest('action 参数错误');
  const status = contract.actions[key as keyof typeof contract.actions];
  return inTransaction(connection, async () => {
    await update(connection, scope, status);
    const row = await v2One(connection, contract.sql.readStatus, scope);
    if (!row) v2ServerError();
    return v2Ok({ statement_id: Number(row.STATEMENT_ID), status: v2String(row.STATUS), updated_at: v2String(row.UPDATED_AT) });
  });
}

/**
 * 为当前用户的指定处置记录提交申诉。
 * 事务内先锁定处置记录再检查待处理申诉：相同申诉内容按幂等返回原记录，不同内容则报 409 冲突；
 * 新建申诉后同步将处置记录状态推进为 `appealed`。
 */
export async function v2CreateStatementAppeal(event: H3Event, connection: Connection): Promise<V2Response<V2StatementAppealData>> {
  const scope = target(event);
  const body = await v2Body(event);
  const message = typeof body.appeal_message === 'string' ? body.appeal_message.trim() : '';
  if (message === '') v2BadRequest('appeal_message 不能为空');
  // 限制 UTF-8 字节上限并拒绝 NUL 字符，避免数据库字段截断或截断攻击
  if (Buffer.byteLength(message) > contract.maxAppealBytes || message.includes('\0')) v2BadRequest('appeal_message 参数错误');
  return inTransaction(connection, async () => {
    // 先行级锁定处置记录，串行化针对同一记录的并发申诉提交
    const statement = await v2One(connection, contract.sql.lock, scope);
    if (!statement) v2NotFound('处置记录不存在');
    const pending = await v2One(connection, contract.sql.pending, scope);
    let appealId: number;
    let status = v2String(statement.STATUS);
    if (pending) {
      // 已有待处理申诉时：内容一致视为重试幂等成功，内容不一致则拒绝覆盖
      if (v2String(pending.APPEAL_MESSAGE) !== message) v2Conflict('已有待处理申诉');
      appealId = Number(pending.APPEAL_ID);
    } else {
      appealId = Number((await v2One(connection, contract.sql.next))?.ID);
      if (!Number.isSafeInteger(appealId) || appealId < 1) v2ServerError();
      const count = await v2Execute(connection, contract.sql.insert, {
        ...scope, appeal_id: appealId, appeal_message: message
      }, false);
      if (count !== 1) v2ServerError();
      status = 'appealed';
      await update(connection, scope, status);
    }
    if (!Number.isSafeInteger(appealId) || appealId < 1) v2ServerError();
    return v2Ok({ statement_id: scope.statement_id, status, appeal_id: appealId, appeal_status: 'pending' });
  });
}
