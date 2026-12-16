/**
 * 内容审核与社区治理前端服务层（面向版主/管理员后台）。
 *
 * 职责与核心流程：
 * - 封装待审内容队列、审核统计看板、举报单处理、用户管控、申诉审批与审核配置读写等 v2 接口；
 * - 统一将后端蛇形字段 DTO 与分页元信息转换为页面 ViewModel；
 * - 在内容审核列表映射中自动校验 AI 情感辅助信号范围并过滤私有媒体附件，防止非公开媒体在审核视图中泄漏。
 */
import type {
  V2ApiMeta,
  V2MediaAsset,
  V2ModerationAppeal,
  V2ModerationContentItem,
  V2ModerationReport,
  V2ModerationSetting,
  V2ModerationStats,
  V2ModerationUserItem,
  V2PagedResult
} from '@/types/v2';
import type {
  ModerationContentPageVM,
  ModerationContentRequestVM,
  ModerationAppealPageVM,
  ModerationAppealVM,
  ModerationReportPageVM,
  ModerationReportRequestVM,
  ModerationReportStatusVM,
  ModerationReportVM,
  ModerationSettingVM,
  ModerationStatsVM,
  ModerationTweetVM,
  ModerationUserPageVM,
  ModerationUserRequestVM,
  ModerationUserVM
} from '@/types/moderation';
import type { PageViewModel } from '@/types/posts';
import { isPrivateMediaContent } from '@/utils/private-media';
import {
  v2GetModerationSettings as apiGetModerationSettings,
  v2GetModerationStats as apiGetModerationStats,
  v2ListModerationContent as apiListModerationContent,
  v2ListModerationAppeals as apiListModerationAppeals,
  v2ListModerationReports as apiListModerationReports,
  v2ListModerationUsers as apiListModerationUsers,
  v2ModeratePost as apiModeratePost,
  v2ModerateUser as apiModerateUser,
  v2PatchModerationAppeal as apiPatchModerationAppeal,
  v2PatchModerationReport as apiPatchModerationReport,
  v2PatchModerationSettings as apiPatchModerationSettings
} from '@/api/v2/moderation';
import {
  normalizePublicMediaUrl,
  normalizeAvatarUrl
} from '@/utils/assets';

/** 合并 v2 分页结果与映射后的视图项列表，缺失分页元信息时回退为当前页数据推断值。 */
function mapPageMeta<TDto, TViewModel>(
  result: V2PagedResult<TDto>,
  items: TViewModel[]
): PageViewModel<TViewModel> {
  const meta: V2ApiMeta | null = result.meta;
  return {
    items,
    total: meta?.total ?? items.length,
    page: meta?.page ?? 1,
    pageSize: meta?.page_size ?? items.length,
    hasNext: meta?.has_next ?? false
  };
}

/** 将审核条目中的公开媒体 DTO 规范化为图片或视频预览对象。 */
function mapMedia(media: V2MediaAsset): {
  type: 'image' | 'video';
  url: string;
  thumbnail?: string;
} {
  const type =
    media.media_type === 'video' ||
    media.mime_type.startsWith('video/')
      ? 'video'
      : 'image';
  return {
    type,
    url: normalizePublicMediaUrl(media.public_url),
    thumbnail: media.thumbnail_url
      ? normalizePublicMediaUrl(media.thumbnail_url)
      : undefined
  };
}

/** 将举报记录 DTO 映射为举报列表视图模型（举报人与处理人优先展示昵称，缺省回退用户名）。 */
function mapReport(
  report: V2ModerationReport
): ModerationReportVM {
  return {
    id: report.report_id,
    targetType: report.target_type,
    targetId: report.target_id,
    reporterName:
      report.reporter?.display_name ||
      report.reporter?.username ||
      '',
    reporterUsername: report.reporter?.username || '',
    reason: report.reason,
    description: report.description,
    evidenceUrl: report.evidence_url,
    status: report.status,
    priority: report.priority,
    handledByName:
      report.handled_by?.display_name ||
      report.handled_by?.username ||
      '',
    createdAt: report.created_at,
    updatedAt: report.updated_at,
    resolvedAt: report.resolved_at
  };
}

/**
 * 将待审帖子条目 DTO 映射为审核工作台卡片模型。
 * 逻辑要点：
 * - 校验 `sentiment_signal` 的标签属于合法三分类且置信度在 `[0, 1]` 有限数值区间内才透出；
 * - 过滤掉标记为私有内容（`isPrivateMediaContent`）的媒体资源。
 */
function mapContentItem(
  item: V2ModerationContentItem
): ModerationTweetVM {
  const signal = item.sentiment_signal;
  // 防御性校验 AI 情感信号格式，丢弃异常标签或越界置信度
  const validSignal = signal && ['negative','neutral','positive'].includes(signal.label) &&
    Number.isFinite(signal.confidence) && signal.confidence >= 0 && signal.confidence <= 1;
  return {
    id: item.post_id,
    caseId: item.case_id,
    assignedTo: item.assigned_to ? {
      id: item.assigned_to.user_id,
      name: item.assigned_to.display_name || item.assigned_to.username
    } : undefined,
    content: item.content,
    author: {
      id: item.author.user_id,
      username: item.author.username,
      nickname:
        item.author.display_name || item.author.username,
      avatar: normalizeAvatarUrl(item.author.avatar_url),
      isVerified: item.author.is_verified === 1
    },
    media: item.media.filter(media => !isPrivateMediaContent(media.media_id, media.public_url)).map(mapMedia),
    reportCount: item.report_count,
    reportReasons: item.report_reasons,
    reports: item.reports.map(mapReport),
    status: item.status,
    priority: item.priority,
    ...(validSignal ? {sentimentSignal:signal} : {}),
    createdAt: item.created_at,
    reportedAt: item.reported_at,
    likes: item.likes_count,
    retweets: item.retweets_count,
    replies: item.replies_count
  };
}

/** 映射审核工作台核心统计看板指标（待审、通过、拒绝、标记、处理耗时与申诉通过率）。 */
function mapStats(
  stats: V2ModerationStats
): ModerationStatsVM {
  return {
    pending: stats.pending,
    approved: stats.approved,
    rejected: stats.rejected,
    flagged: stats.flagged,
    todayProcessed: stats.today_processed,
    avgProcessMinutes: stats.avg_process_minutes,
    openReports: stats.open_reports,
    appealSuccessRate: stats.appeal_success_rate
  };
}

/** 将审核后台的用户管理条目 DTO 转换为视图模型（整型状态位转换为布尔值）。 */
function mapUser(
  user: V2ModerationUserItem
): ModerationUserVM {
  return {
    id: user.user_id,
    username: user.username,
    name: user.display_name || user.username,
    avatarUrl: normalizeAvatarUrl(user.avatar_url),
    email: user.email,
    status: user.status,
    active: user.is_active === 1,
    verified: user.is_verified === 1,
    followersCount: user.followers_count,
    postsCount: user.posts_count,
    likesCount: user.likes_count,
    reportCount: user.report_count,
    activeRestriction: user.active_restriction,
    restrictionUntil: user.restriction_until,
    createdAt: user.created_at,
    updatedAt: user.updated_at
  };
}

/** 将审核策略配置项 DTO 映射为表单渲染视图模型。 */
function mapSetting(
  setting: V2ModerationSetting
): ModerationSettingVM {
  return {
    key: setting.key,
    value: setting.value,
    valueType: setting.value_type,
    label: setting.label,
    description: setting.description,
    updatedAt: setting.updated_at
  };
}

/** 将用户处罚申诉记录 DTO 映射为申诉审批视图模型。 */
function mapAppeal(
  appeal: V2ModerationAppeal
): ModerationAppealVM {
  return {
    id: appeal.appeal_id,
    statementId: appeal.statement_id,
    userId: appeal.user.user_id,
    userName:
      appeal.user.display_name || appeal.user.username,
    username: appeal.user.username,
    message: appeal.appeal_message,
    status: appeal.appeal_status,
    adminResponse: appeal.admin_response,
    createdAt: appeal.created_at,
    updatedAt: appeal.updated_at
  };
}

/** 分页查询待审/历史内容队列，固定附带 `sentiment_signal: '1'` 以请求后端附带 AI 情感研判信号。 */
export async function listModerationContent(
  request: ModerationContentRequestVM = {}
): Promise<ModerationContentPageVM> {
  const result = await apiListModerationContent({
    q: request.q,
    status: request.status,
    priority: request.priority,
    reason: request.reason,
    date_range: request.dateRange,
    sort: request.sort,
    sentiment_signal: '1',
    page: request.page,
    page_size: request.pageSize
  });
  return mapPageMeta(result, result.items.map(mapContentItem));
}

/** 获取审核后台概览统计数据。 */
export async function getModerationStats(): Promise<ModerationStatsVM> {
  return mapStats(await apiGetModerationStats());
}

/** 对指定帖子执行审核动作（批准/拒绝/标记/删除/恢复/认领/释放）并记录审核备注。 */
export async function moderatePost(
  postId: number,
  action:
    | 'approve'
    | 'reject'
    | 'flag'
    | 'remove'
    | 'restore'
    | 'claim'
    | 'release',
  note = ''
): Promise<ModerationTweetVM> {
  return mapContentItem(
    await apiModeratePost(postId, {
      action,
      note
    })
  );
}

/** 分页查询用户举报工单列表（支持按状态、理由与目标类型筛选）。 */
export async function listModerationReports(
  request: ModerationReportRequestVM = {}
): Promise<ModerationReportPageVM> {
  const result = await apiListModerationReports({
    status: request.status,
    reason: request.reason,
    target_type: request.targetType,
    page: request.page,
    page_size: request.pageSize
  });
  return mapPageMeta(result, result.items.map(mapReport));
}

/** 更新指定举报单的处理状态并返回最新记录。 */
export async function updateModerationReportStatus(
  reportId: number,
  status: ModerationReportStatusVM
): Promise<ModerationReportVM> {
  return mapReport(
    await apiPatchModerationReport(reportId, status)
  );
}

/** 分页查询社区用户治理列表（支持关键词、状态过滤与排序）。 */
export async function listModerationUsers(
  request: ModerationUserRequestVM = {}
): Promise<ModerationUserPageVM> {
  const result = await apiListModerationUsers({
    q: request.q,
    status: request.status,
    sort: request.sort,
    page: request.page,
    page_size: request.pageSize
  });
  return mapPageMeta(result, result.items.map(mapUser));
}

/** 分页查询用户提交的处罚申诉列表。 */
export async function listModerationAppeals(request: {
  status?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<ModerationAppealPageVM> {
  const result = await apiListModerationAppeals({
    status: request.status,
    page: request.page,
    page_size: request.pageSize
  });
  return mapPageMeta(result, result.items.map(mapAppeal));
}

/** 审批指定用户申诉（通过或驳回）并附带管理员回复意见。 */
export async function updateModerationAppeal(
  appealId: number,
  status: 'approved' | 'rejected',
  adminResponse = ''
): Promise<ModerationAppealVM> {
  return mapAppeal(
    await apiPatchModerationAppeal(appealId, {
      appeal_status: status,
      admin_response: adminResponse
    })
  );
}

/** 对目标用户执行治理操作（封禁/解封/禁言/解除禁言/添加内部备注）。 */
export async function moderateUser(
  userId: number,
  action: 'ban' | 'unban' | 'mute' | 'unmute' | 'note',
  options: {
    reason?: string;
    note?: string;
    durationHours?: number;
  } = {}
): Promise<ModerationUserVM> {
  return mapUser(
    await apiModerateUser(userId, {
      action,
      reason: options.reason,
      note: options.note,
      duration_hours: options.durationHours
    })
  );
}

/** 读取全局审核规则与阈值配置列表。 */
export async function getModerationSettings(): Promise<
  ModerationSettingVM[]
> {
  return (await apiGetModerationSettings()).map(mapSetting);
}

/** 批量提交审核配置键值变更并返回服务端生效后的最新配置列表。 */
export async function updateModerationSettings(
  settings: ModerationSettingVM[]
): Promise<ModerationSettingVM[]> {
  return (
    await apiPatchModerationSettings({
      settings: settings.map(setting => ({
        key: setting.key,
        value: setting.value
      }))
    })
  ).map(mapSetting);
}
