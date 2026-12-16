/**
 * 用户举报（Moderation Reports）创建与审核流转服务模块。
 * 面向普通用户提供内容/用户举报入库（支持同参数幂等重放、异参数冲突拦截与审核案件自动合并建档），
 * 面向审核员提供多维度筛选分页查询及加锁状态流转接口。
 */
import { hintAudience } from './unread-hints';
import { getRouterParam, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/moderation-reports.json';
import {
  v2Auth, v2BadRequest, v2Body, v2Conflict, v2Execute, v2Forbidden, v2NotFound, v2Ok, v2One,
  v2Page, v2PageMeta, v2QueryString, v2Rows, v2ServerError
} from '~/server/utils/v2';
import { ensureModerationSchema, mapReport, requireModerationAccess } from './moderation';

// 契约定义的举证 URL 白名单格式正则。
const evidenceLink = new RegExp(contract.create.evidencePattern);

/** 校验必填枚举字段属于允许的白名单集合，否则返回 400。 */
function requiredChoice(value: unknown, field: string, choices: string[]): string {
  const choice = typeof value === 'string' ? value.trim() : '';
  if (!choices.includes(choice)) v2BadRequest(`${field} 参数错误`);
  return choice;
}

/** 校验举报补充说明或举证链接文本（控制 UTF-8 字节上限并拒绝 `\0` 空字节）。 */
function reportText(value: unknown, field: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') v2BadRequest(`${field} 参数错误`);
  const text = value.trim();
  if (Buffer.byteLength(text) > contract.create.maxTextBytes || text.includes('\0')) {
    v2BadRequest(`${field} 参数错误`);
  }
  return text;
}

/**
 * 提交新的举报记录。
 * 事务内先核验举报目标存在且非本人，再检查当前用户对该目标是否已有未结案举报：
 * 若参数完全一致则幂等复用原记录，否则抛出 409；新举报会同步 `MERGE` 关联审核案件并在提交后提醒审核端刷新。
 */
export async function v2CreateReport(event: H3Event, connection: Connection) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId: viewer_id } = v2Auth(event);
  const body = await v2Body(event);
  const target_type = requiredChoice(body.target_type, 'target_type', contract.targetTypes) as keyof typeof contract.create.targets;
  const value = body.target_id;
  const target_id = typeof value === 'number' ? value :
    typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : 0;
  if (!Number.isSafeInteger(target_id) || target_id <= 0) v2BadRequest('target_id 参数错误');
  const reason = requiredChoice(body.reason, 'reason', contract.reasons);
  const priority = body.priority === undefined ? 'normal' : requiredChoice(body.priority, 'priority', contract.create.priorities);
  const description = reportText(body.description, 'description');
  const evidence_url = reportText(body.evidence_url, 'evidence_url');
  if (evidence_url && !evidenceLink.test(evidence_url)) v2BadRequest('evidence_url 参数错误');
  if (target_type === 'user' && target_id === viewer_id) v2Forbidden('不能举报自己');
  await ensureModerationSchema(connection);

  try {
    // 校验被举报目标（帖子/评论/用户等）在当前查看者视角下存在且可访问。
    if (!await v2One(connection, contract.create.targets[target_type], { target_id, viewer_id })) {
      v2NotFound('举报目标不存在');
    }
    const scope = { target_type, target_id };
    const actor = { ...scope, viewer_id };
    const open = await v2One(connection, contract.sql.findOpen, actor);
    let report_id: number;
    if (open) {
      // 同一用户对同一目标存在未结案举报时：完全一致按幂等重放处理，内容变更则报 409 冲突。
      if (open.REASON !== reason || open.PRIORITY !== priority ||
          (open.DESCRIPTION ?? '') !== description || (open.EVIDENCE_URL ?? '') !== evidence_url) {
        v2Conflict('已有待处理举报');
      }
      report_id = Number(open.REPORT_ID);
    } else {
      report_id = Number((await v2One(connection, contract.sql.next))?.REPORT_ID);
      if (!Number.isSafeInteger(report_id) || report_id <= 0) v2ServerError();
      const inserted = await v2Execute(connection, contract.sql.insert, {
        ...actor, report_id, reason, priority, description: description || null, evidence_url: evidence_url || null
      }, false);
      // 举报入库与审核案件建档/计数合并必须在同一事务中原子成功。
      if (inserted !== 1 || await v2Execute(connection, contract.sql.mergeCase, scope, false) !== 1) {
        v2ServerError();
      }
    }
    const row = await v2One(connection, contract.sql.read, { report_id });
    if (!row) v2ServerError();
    const report = await mapReport(connection, viewer_id, row);
    await connection.commit();
    hintAudience('moderation');
    return v2Ok(report, 'report created');
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}

/** 解析举报列表查询筛选条件：`all` 映射为 `null`（不筛选），非法值回退至默认安全枚举。 */
function filter(event: H3Event, key: string, values: string[], fallback: string): string | null {
  const raw = v2QueryString(event, key, 'all');
  return raw === 'all' ? null : values.includes(raw) ? raw : fallback;
}

/** 审核员分页查询举报列表，支持按处理状态、举报原因与目标类型过滤，并并发补全关联主体信息。 */
export async function v2ListModerationReports(event: H3Event, connection: Connection) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = await requireModerationAccess(event, connection);
  await ensureModerationSchema(connection);
  const page = v2Page(event);
  const rows = await v2Rows(connection, contract.sql.list, {
    status: filter(event, 'status', contract.statuses, 'pending'),
    reason: filter(event, 'reason', contract.reasons, 'other'),
    target_type: filter(event, 'target_type', contract.targetTypes, 'post'),
    start_row: page.start,
    end_row: page.end
  });
  const reports = await Promise.all(rows.filter(row => Number(row.REPORT_ID) > 0)
    .map(row => mapReport(connection, userId, row)));
  return v2Ok(reports, 'moderation reports listed',
    v2PageMeta(page.page, page.page_size, Number(rows[0]?.TOTAL ?? 0)));
}

/**
 * 审核员更新单条举报的处理状态。
 * 事务内锁定举报行，将 `resolved`/`dismissed` 视为已完结终态并同步记录当前处理人；
 * 若状态、处理人与完结标记均未变化则跳过冗余 UPDATE，保持幂等。
 */
export async function v2PatchModerationReport(event: H3Event, connection: Connection) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = await requireModerationAccess(event, connection);
  await ensureModerationSchema(connection);
  const raw = getRouterParam(event, 'report_id', { decode: true }) ?? '';
  const report_id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(report_id)) v2BadRequest('report_id 参数错误');
  const body = await v2Body(event);
  const status = typeof body.status === 'string' ? body.status.trim() : '';
  if (!contract.statuses.includes(status)) v2BadRequest('status 参数错误');

  try {
    const current = await v2One(connection, contract.sql.lock, { report_id });
    if (!current) v2NotFound('举报不存在');
    const terminal = status === 'resolved' || status === 'dismissed';
    if (current.STATUS !== status || Number(current.HANDLED_BY) !== userId || Number(current.IS_RESOLVED) !== Number(terminal)) {
      if (await v2Execute(connection, contract.sql.update, { report_id, status, handled_by: userId }, false) !== 1) {
        v2ServerError();
      }
    }
    const row = await v2One(connection, contract.sql.read, { report_id });
    if (!row) v2ServerError();
    const report = await mapReport(connection, userId, row);
    await connection.commit();
    return v2Ok(report, 'report updated');
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}
