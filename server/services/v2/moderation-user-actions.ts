// 用户审核处置服务：支持封禁、解封、禁言、解除禁言与审核备注操作。
// 上游由 `/api/v2/moderation/users/:user_id` 路由调用，依赖规格契约 JSON 中的 SQL 模板在单事务内完成
// 目标用户加锁、状态机校验、限制记录变更、案件维护与审计落库，提交后向审核端发送未读刷新提示。
import { hintAudience } from './unread-hints';
import { getRouterParam, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/moderation-user-actions.json';
import {
  v2BadRequest, v2Body, v2Conflict, v2Execute, v2Forbidden, v2NotFound, v2Ok, v2One, v2ServerError
} from '~/server/utils/v2';
import { ensureModerationSchema, requireModerationAccess } from './moderation';
import { readModerationUsers } from './moderation-user-queue';

// 解析处罚时长（小时）：接受安全整数或纯数字字符串，范围限定在 [0, maxDurationHours]，非法返回 null。
function parseHours(value: unknown): number | null {
  const raw = typeof value === 'string' ? value.trim() : value;
  const hours = typeof raw === 'number' ? raw :
    typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(hours) && hours >= 0 && hours <= contract.maxDurationHours ? hours : null;
}

// 执行单个用户的审核处罚或备注动作，保证状态校验、会话吊销、限制生效与审计记录在同一事务内原子提交。
export async function v2ModerateUser(event: H3Event, connection: Connection) {
  // 审核接口包含敏感管理操作，禁止任何中间层缓存响应。
  setResponseHeader(event,'Cache-Control','private, no-store');
  const {userId:viewer_id} = await requireModerationAccess(event,connection);
  const raw = getRouterParam(event,'user_id',{decode:true}) ?? '';
  const user_id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(user_id)) v2BadRequest('user_id 参数错误');
  // 禁止审核员对自己执行任何处罚操作，避免误锁管理账号。
  if (user_id === viewer_id) v2Forbidden('不能处罚自己');
  const body = await v2Body(event);
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  if (!contract.actions.includes(action)) v2BadRequest('action 参数错误');
  // 校验可选文本字段：剔除首尾空白，拒绝 NUL 字符并按 UTF-8 字节上限拦截超长输入。
  const text = (field: 'reason' | 'note', max: number) => {
    const raw = body[field];
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') v2BadRequest(`${field} 参数错误`);
    const value = raw.trim();
    if (value.includes('\0') || Buffer.byteLength(value) > max) v2BadRequest(`${field} 参数错误`);
    return value;
  };
  const reason = text('reason',contract.maxReasonBytes) || null;
  const note = text('note',contract.maxNoteBytes) || null;
  const adding = action === 'ban' || action === 'mute';
  let hours: number | null = null;
  // 仅新增限制类动作（ban/mute）解析 duration_hours；禁言必须大于 0（0 仅用于永久封禁）。
  if (adding && Object.hasOwn(body,'duration_hours')) {
    hours = parseHours(body.duration_hours);
    if (hours === null || (action === 'mute' && hours === 0)) v2BadRequest('duration_hours 参数错误');
  }

  const sql = contract.sql;
  const key = {user_id};
  await ensureModerationSchema(connection);
  try {
    // 对目标用户行加写锁，串行化同一用户的并发审核操作。
    const target = await v2One(connection,sql.lock,key);
    if (!target) v2NotFound('用户不存在');
    const banState = target.STATUS === 'suspended' && Number(target.IS_ACTIVE) === 0;
    const activeState = target.STATUS === 'active' && Number(target.IS_ACTIVE) === 1;
    // 封禁/解封状态机校验：仅允许活跃账号，或当前处于审核封禁态且存在封禁历史的账号，防止误改注销/待审等异常账号。
    if (action === 'ban' || action === 'unban') {
      if (!activeState && (!banState || !await v2One(connection,sql.banHistory,key))) {
        v2Conflict('账号状态不允许此处置');
      }
    }
    // 未显式指定处罚时长时加载默认配置：禁言优先读系统配置并保底 1 小时，封禁回退契约默认值。
    if (hours === null && adding) {
      const setting = action === 'mute' ? await v2One(connection,sql.defaultMute) : null;
      const fallback = parseHours(setting?.SETTING_VALUE) ?? contract.defaultDurationHours;
      hours = action === 'mute' ? Math.max(fallback,1) : fallback;
    }
    // 封装严格单行 DML 断言，确保事务内每一步写入精准命中 1 行。
    const exact = async (query: string, params: Record<string,string|number|null>) => {
      if (await v2Execute(connection,query,params,false) !== 1) v2ServerError();
    };
    // 确保目标用户已关联审核案件记录，不存在时先创建再回读 case_id。
    let record = await v2One(connection,sql.case,key);
    if (!record) {
      await exact(sql.create,key);
      record = await v2One(connection,sql.case,key);
    }
    const case_id = Number(record?.CASE_ID);
    if (!Number.isSafeInteger(case_id) || case_id <= 0) v2ServerError();
    // 封禁强制置为 suspended/is_active=0；解封仅在当前确实为封禁态时才恢复为 active。
    if (action === 'ban' || (action === 'unban' && banState)) {
      await exact(sql.updateUser,{user_id,status:action === 'ban' ? 'suspended' : 'active',active:action === 'ban' ? 0 : 1});
    }
    // 封禁时立即吊销目标用户的全部现有登录会话，使其强制下线。
    if (action === 'ban') await v2Execute(connection,sql.revokeSessions,key,false);
    // 非备注动作需同步维护限制表：先失效同类型旧限制，若是新增类动作再插入新限制。
    if (action !== 'note') {
      const kind = action === 'ban' || action === 'unban' ? 'ban' : 'mute';
      const params = {user_id,viewer_id,kind};
      await v2Execute(connection,sql.revokeRestriction,params,false);
      if (adding) await exact(sql.addRestriction,{...params,reason,hours});
    }
    // 写入审计流水并在同一事务视图中回读最新用户队列快照。
    await exact(sql.audit,{user_id,viewer_id,case_id,action,reason,note,hours});
    const {items:[user]} = await readModerationUsers(connection,{userId:user_id,start:1,end:1});
    if (!user) v2ServerError();
    await connection.commit();
    // 提交后再广播审核未读提示，避免未提交数据触发前端空刷新。
    hintAudience('moderation');
    return v2Ok(user,'user moderation action applied');
  } catch (error) {
    // 任意一步失败均回滚整笔事务，若回滚自身异常则向上转为 500。
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}
