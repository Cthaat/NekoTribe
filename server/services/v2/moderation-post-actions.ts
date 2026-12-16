/**
 * 帖子单条与批量审核处置服务模块。
 * 根据 `moderation-post-actions.json` 契约执行标记、领取/释放、通过、拒绝与下架等动作，
 * 联动运行时审核配置开关、审核案件懒创建、帖子可见性变更、关联举报状态同步及审计落库。
 */
import { hintAudience } from './unread-hints';
import { getRouterParam, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/moderation-post-actions.json';
import {
  v2BadRequest, v2Body, v2Conflict, v2Execute, v2Forbidden, v2NotFound, v2Ok, v2One, v2Rows, v2ServerError
} from '~/server/utils/v2';
import { ensureModerationSchema, readModerationContent, requireModerationAccess } from './moderation';

/** 契约允许的帖子审核动作枚举键。 */
type Action = keyof typeof contract.actions;

/** 严格解析并校验正安全整数帖子 ID。 */
function postId(value: unknown): number {
  const id = typeof value === 'number' ? value :
    typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : 0;
  if (!Number.isSafeInteger(id) || id <= 0) v2BadRequest('post_id 参数错误');
  return id;
}

/** 校验可选的 `note`/`reason` 审核文本字段（拒绝非字符串、空字节及超出契约字节上限的内容）。 */
function text(value: unknown, max: number, field: 'note' | 'reason'): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') v2BadRequest(`${field} 参数错误`);
  const content = value.trim();
  if (content.includes('\0') || Buffer.byteLength(content) > max) v2BadRequest(`${field} 参数错误`);
  return content;
}

/**
 * 单帖与批量审核共用的核心事务引擎。
 * 依次完成权限与参数校验、运行时配置策略检查、按升序帖子 ID 锁定与案件懒建档、
 * 帖子/案件/举报/审计四表原子联动更新，并在事务提交成功后向审核端广播未读提示。
 */
async function apply<T>(
  event: H3Event,
  connection: Connection,
  bulk: boolean,
  readResult: (ids: number[], viewerId: number) => T | Promise<T>
): Promise<T> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const {userId:viewer_id} = await requireModerationAccess(event, connection);
  const body = await v2Body(event);
  // 未传 action 时默认执行 `flag`；批量审核禁止 `claim`/`release` 领取控制动作。
  const action = body.action === undefined ? 'flag' : typeof body.action === 'string' ? body.action.trim() : '';
  if (!Object.hasOwn(contract.actions, action) || (bulk && (action === 'claim' || action === 'release'))) {
    v2BadRequest('action 参数错误');
  }
  const note = text(body.note,contract.maxNoteBytes,'note');
  const reason = text(body.reason,contract.maxReasonBytes,'reason');
  let ids: number[];
  if (bulk) {
    if (!Array.isArray(body.post_ids) || !body.post_ids.length || body.post_ids.length > contract.maxPosts) {
      v2BadRequest('post_ids 参数错误');
    }
    // 去重并按 post_id 升序处理，确保并发批量审核按统一顺序加锁防止死锁。
    ids = [...new Set((body.post_ids as unknown[]).map(postId))].sort((a,b) => a-b);
  } else {
    ids = [postId(getRouterParam(event,'post_id',{decode:true}))];
  }
  const spec = contract.actions[action as Action];
  const queries = contract.sql;
  await ensureModerationSchema(connection);
  try {
    // 在事务内读取实时审核策略开关（默认缺失时按开启处理，仅显式 `'0'`/`'false'` 视为关闭）。
    const settings = await v2Rows(connection,queries.settings);
    const enabled = (key: string) => !['0','false'].includes(
      String(settings.find(row => row.SETTING_KEY === key)?.SETTING_VALUE ?? '').trim().toLowerCase()
    );
    if ((action === 'claim' || action === 'release') && !enabled('allow_moderator_claim')) v2Forbidden('审核领取已关闭');
    if ((action === 'reject' || action === 'remove') && enabled('require_note_on_reject') && !note) v2BadRequest('请填写审核备注');
    // 先全量确认并锁定所有目标帖子存在，避免批量执行到中途才发现不存在记录。
    for (const post_id of ids) {
      if (!await v2One(connection,queries.post,{post_id})) v2NotFound('帖子不存在');
    }
    for (const post_id of ids) {
      let current = await v2One(connection,queries.case,{post_id});
      if (!current) {
        // 首次被审核处置的帖子自动补建对应审核案件记录。
        if (await v2Execute(connection,queries.create,{post_id},false) !== 1) v2ServerError();
        current = await v2One(connection,queries.case,{post_id});
      }
      const case_id = Number(current?.CASE_ID);
      if (!Number.isSafeInteger(case_id) || case_id <= 0) v2ServerError();
      const assigned = Number(current?.ASSIGNED_TO);
      // 案件已由其他审核员领取时，禁止当前审核员强行领取或释放。
      if ((action === 'claim' || action === 'release') && assigned && assigned !== viewer_id) v2Conflict('案件由其他审核员领取');
      if (spec.deleted !== null && await v2Execute(connection,queries.updatePost,{post_id,deleted:spec.deleted},false) !== 1) v2ServerError();
      if (await v2Execute(connection,queries.updateCase,{case_id,status:spec.status,action,viewer_id},false) !== 1) v2ServerError();
      await v2Execute(connection,queries.updateReports,{post_id,status:spec.report,viewer_id},false);
      if (await v2Execute(connection,queries.audit,{case_id,post_id,action,viewer_id,reason:reason || null,note:note || null},false) !== 1) v2ServerError();
    }
    const result = await readResult(ids,viewer_id);
    await connection.commit();
    // 仅在事务成功落盘后推送审核端未读刷新信号。
    hintAudience('moderation');
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}

/** 对单条帖子执行审核动作并返回更新后的完整审核队列视图项。 */
export async function v2ModeratePost(event: H3Event, connection: Connection) {
  const result = await apply(event,connection,false,async ([post_id],viewer_id) => {
    const {items:[item]} = await readModerationContent(connection,{viewer_id,post_id,start_row:1,end_row:1});
    if (!item) v2ServerError();
    return item;
  });
  return v2Ok(result,'moderation action applied');
}

/** 对一批帖子原子执行同一审核动作并返回实际去重处理数量 `processed_count`。 */
export async function v2BulkModeratePosts(event: H3Event, connection: Connection) {
  const result = await apply(event,connection,true,ids => ({processed_count:ids.length}));
  return v2Ok(result,'bulk moderation action applied');
}
