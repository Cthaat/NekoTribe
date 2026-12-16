/**
 * 账号资源统计与数据导出服务（v2）。
 * 负责查询当前登录用户的 AI 模型配额、媒体存储用量与 AI 对话历史计数，
 * 并支持将帖子与收藏记录按 JSON 或 Markdown 附件形式导出。
 * SQL 契约来自 `specifications/requirements/account-resources.json`，
 * 所有响应均标记 `private, no-store` 以避免敏感数据被中间层缓存。
 */
import { getQuery, setResponseHeader, type H3Event } from 'h3';
import oracledb from 'oracledb';
import contract from '../../../specifications/requirements/account-resources.json';
import { safeV2Action } from '~/server/utils/auth-entry-errors';
import { readAiAccountQuota } from '~/server/utils/ai-model-quota';
import { v2Auth, v2BadRequest, v2Ok, v2One, v2Rows, v2WithConnection } from '~/server/utils/v2';

/**
 * 获取当前登录用户的账号资源使用概览。
 * 先从 Redis 读取 AI 模型配额，再查询 Oracle 汇总媒体占用字节/文件数及 AI 历史会话数。
 */
export async function getAccountUsage(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const user_id = v2Auth(event).userId;
  // 先读 Redis 中的实时 AI 配额，再打开 Oracle 连接统计持久化用量
  const ai_quota = await readAiAccountQuota(event.context.aiQuotaRedis, user_id);
  return safeV2Action(() => v2WithConnection(event, async connection => {
    const row = await v2One(connection, contract.sql.usage, { user_id });
    return v2Ok({
      ai_quota,
      media: { bytes: Number(row?.BYTES ?? 0), files: Number(row?.FILES ?? 0) },
      ai_history: { conversations: Number(row?.CONVERSATIONS ?? 0) }
    });
  }));
}

/** 导出结构中的单条收藏记录。 */
interface Bookmark {
  post_id: number;
  created_at: string;
}

/** 导出结构中的单条帖子记录（在收藏基础字段上增加可选正文）。 */
interface ExportPost extends Bookmark {
  content: string | null;
}

/**
 * 将用户的帖子与收藏记录渲染为可下载的 Markdown 文本。
 * 帖子正文统一规范换行符并缩进 4 空格，避免正文中自带的 Markdown 语法破坏导出文档结构。
 */
function markdown(posts: ExportPost[], bookmarks: Bookmark[]) {
  const lines = ['# NekoTribe account export', '', '## Posts', ''];
  for (const post of posts) {
    lines.push(`### Post ${post.post_id}`, '', post.created_at, '');
    if (post.content) {
      // 统一 CRLF/CR 为 LF 后按 4 空格代码块缩进输出，防止正文标题或列表语法干扰章节层级
      for (const line of post.content.replace(/\r\n?/g, '\n').split('\n')) lines.push(`    ${line}`);
      lines.push('');
    }
  }
  lines.push('## Bookmarks', '');
  for (const bookmark of bookmarks) lines.push(`- Post ${bookmark.post_id} · ${bookmark.created_at}`);
  return lines.join('\n') + '\n';
}

/**
 * 导出当前登录用户的帖子与收藏数据。
 * 支持 `format=json`（默认）和 `format=markdown`，设置附件下载头后按指定格式返回。
 */
export async function exportAccountData(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const user_id = v2Auth(event).userId;
  const format = getQuery(event).format ?? 'json';
  if (format !== 'json' && format !== 'markdown') v2BadRequest('format 参数错误');
  const { data } = await safeV2Action(() => v2WithConnection(event, async connection => {
    // 帖子正文为 CLOB 列，通过 fetchTypeHandler 直接按字符串拉取，避免返回 Lob 流对象
    const { rows } = await connection.execute<{ POST_ID: number; CONTENT: string | null; CREATED_AT: string }>(
      contract.sql.posts, { user_id }, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        fetchTypeHandler: metadata => metadata.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined
      }
    );
    const posts = (rows ?? []).map(row => ({
      post_id: row.POST_ID, content: row.CONTENT, created_at: row.CREATED_AT
    }));
    const bookmarkRows = await v2Rows(connection, contract.sql.bookmarks, { user_id });
    const bookmarks = bookmarkRows.map(row => ({
      post_id: Number(row.POST_ID), created_at: String(row.CREATED_AT)
    }));
    return v2Ok({ posts, bookmarks });
  }));
  // 根据导出格式设置对应的文件扩展名与附件下载响应头
  const extension = format === 'json' ? 'json' : 'md';
  setResponseHeader(event, 'Content-Disposition', `attachment; filename="nekotribe-account.${extension}"`);
  setResponseHeader(event, 'Content-Type', format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8');
  return format === 'json' ? data : markdown(data.posts, data.bookmarks);
}
