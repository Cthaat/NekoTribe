import { setResponseHeader, type H3Event } from 'h3';
import oracledb from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import {
  v2Auth,
  v2BadRequest,
  v2Body,
  v2DateString,
  v2Execute,
  v2NotFound,
  v2Number,
  v2Ok,
  v2One,
  v2Page,
  v2PageMeta,
  v2Rows,
  v2ServerError,
  v2String
} from '~/server/utils/v2';

export type FeedbackCategory = 'bug' | 'feature' | 'ux' | 'other';
export type FeedbackPlatform = 'web' | 'flutter' | 'api';
export type FeedbackStatus = 'open' | 'acknowledged' | 'resolved';

export interface V2UserFeedbackRecord {
  feedback_id: number;
  user_id: number;
  category: FeedbackCategory;
  subject: string;
  message: string;
  page_path: string | null;
  client_platform: FeedbackPlatform;
  status: FeedbackStatus;
  created_at: string;
}

export interface ParsedFeedbackSubmission {
  category: FeedbackCategory;
  subject: string;
  message: string;
  page_path: string | null;
  client_platform: FeedbackPlatform;
}

const VALID_CATEGORIES = new Set<FeedbackCategory>(['bug', 'feature', 'ux', 'other']);
const VALID_PLATFORMS = new Set<FeedbackPlatform>(['web', 'flutter', 'api']);
const VALID_STATUSES = new Set<FeedbackStatus>(['open', 'acknowledged', 'resolved']);

export const MY_FEEDBACK_LIST_SQL = `SELECT feedback_id, user_id, category, subject, message, page_path, client_platform, status, created_at
FROM (
  SELECT f.feedback_id, f.user_id, f.category, f.subject, f.message, f.page_path, f.client_platform, f.status, f.created_at,
         ROW_NUMBER() OVER (ORDER BY f.created_at DESC, f.feedback_id DESC) AS rn
  FROM n_user_feedback f
  WHERE f.user_id = :user_id
)
WHERE rn > :offset AND rn <= :end_row
ORDER BY rn ASC`;

export const MY_FEEDBACK_COUNT_SQL =
  'SELECT COUNT(*) AS total FROM n_user_feedback WHERE user_id = :user_id';

export function parseFeedbackSubmission(body: Record<string, unknown>): ParsedFeedbackSubmission {
  const rawCategory = Object.hasOwn(body, 'category') && body.category !== undefined && body.category !== null
    ? v2String(body.category).trim().toLowerCase()
    : 'other';
  if (!VALID_CATEGORIES.has(rawCategory as FeedbackCategory)) {
    v2BadRequest('category 仅支持 bug、feature、ux 或 other');
  }

  const subject = typeof body.subject === 'string' ? body.subject.replace(/[\r\n\t]+/g, ' ').trim() : '';
  const subjectLen = Array.from(subject).length;
  if (subjectLen < 1 || subjectLen > 120) {
    v2BadRequest('subject 长度须为 1-120 字符');
  }

  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const messageLen = Array.from(message).length;
  if (messageLen < 5 || messageLen > 2000) {
    v2BadRequest('message 长度须为 5-2000 字符');
  }

  let pagePath: string | null = null;
  if (Object.hasOwn(body, 'page_path') && body.page_path !== undefined && body.page_path !== null) {
    if (typeof body.page_path !== 'string') {
      v2BadRequest('page_path 必须为字符串');
    }
    // eslint-disable-next-line no-control-regex
    const cleaned = body.page_path.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (cleaned.length > 255) {
      v2BadRequest('page_path 长度不能超过 255 字符');
    }
    pagePath = cleaned || null;
  }

  const rawPlatform = Object.hasOwn(body, 'client_platform') && body.client_platform !== undefined && body.client_platform !== null
    ? v2String(body.client_platform).trim().toLowerCase()
    : 'web';
  if (!VALID_PLATFORMS.has(rawPlatform as FeedbackPlatform)) {
    v2BadRequest('client_platform 仅支持 web、flutter 或 api');
  }

  return {
    category: rawCategory as FeedbackCategory,
    subject,
    message,
    page_path: pagePath,
    client_platform: rawPlatform as FeedbackPlatform
  };
}

export function mapFeedbackRow(row: Record<string, unknown>): V2UserFeedbackRecord {
  const catRaw = v2String(row.CATEGORY) as FeedbackCategory;
  const platRaw = v2String(row.CLIENT_PLATFORM) as FeedbackPlatform;
  const statusRaw = v2String(row.STATUS) as FeedbackStatus;
  const rawPage = row.PAGE_PATH === null || row.PAGE_PATH === undefined ? null : v2String(row.PAGE_PATH);
  return {
    feedback_id: v2Number(row.FEEDBACK_ID),
    user_id: v2Number(row.USER_ID),
    category: VALID_CATEGORIES.has(catRaw) ? catRaw : 'other',
    subject: v2String(row.SUBJECT),
    message: v2String(row.MESSAGE),
    page_path: rawPage && rawPage.length > 0 ? rawPage : null,
    client_platform: VALID_PLATFORMS.has(platRaw) ? platRaw : 'web',
    status: VALID_STATUSES.has(statusRaw) ? statusRaw : 'open',
    created_at: v2DateString(row.CREATED_AT) || ''
  };
}

export async function v2CreateUserFeedback(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2UserFeedbackRecord>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const parsed = parseFeedbackSubmission(body);
  await requireFeatureSchema(connection, 'user-feedback');

  try {
    const userRow = await v2One(
      connection,
      'SELECT user_id FROM n_users WHERE user_id = :user_id AND is_active = 1',
      { user_id: auth.userId }
    );
    if (!userRow) v2NotFound('用户不存在');

    const seqRow = await v2One(connection, 'SELECT seq_user_feedback.NEXTVAL AS feedback_id FROM dual');
    const feedbackId = v2Number(seqRow?.FEEDBACK_ID);
    if (!feedbackId) v2ServerError();

    await v2Execute(
      connection,
      `INSERT INTO n_user_feedback (
        feedback_id, user_id, category, subject, message, page_path, client_platform, status
      ) VALUES (
        :feedback_id, :user_id, :category, :subject, :message, :page_path, :client_platform, 'open'
      )`,
      {
        feedback_id: feedbackId,
        user_id: auth.userId,
        category: parsed.category,
        subject: parsed.subject,
        message: parsed.message,
        page_path: parsed.page_path,
        client_platform: parsed.client_platform
      },
      false
    );

    const { rows } = await connection.execute<Record<string, unknown>>(
      `SELECT feedback_id, user_id, category, subject, message, page_path, client_platform, status, created_at
       FROM n_user_feedback WHERE feedback_id = :feedback_id AND user_id = :user_id`,
      { feedback_id: feedbackId, user_id: auth.userId },
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        fetchTypeHandler: metadata =>
          metadata.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined
      }
    );
    const created = rows?.[0];
    if (!created) v2ServerError();
    const mapped = mapFeedbackRow(created);
    await connection.commit();
    return v2Ok(mapped);
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}

export async function v2ListMyUserFeedback(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2UserFeedbackRecord[]>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event);
  await requireFeatureSchema(connection, 'user-feedback');

  const page = v2Page(event);
  const countRow = await v2One(connection, MY_FEEDBACK_COUNT_SQL, { user_id: auth.userId });
  const total = v2Number(countRow?.TOTAL);

  const { rows } = await connection.execute<Record<string, unknown>>(
    MY_FEEDBACK_LIST_SQL,
    { user_id: auth.userId, offset: page.start - 1, end_row: page.end },
    {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: metadata =>
        metadata.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined
    }
  );
  const items = (rows ?? []).map(row => mapFeedbackRow(row));
  return v2Ok(items, 'success', v2PageMeta(page.page, page.page_size, total));
}
