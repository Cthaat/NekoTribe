/**
 * 内容审核与治理工作台前端视图模型及查询参数契约。
 * 映射 `v2.ts` 中的审核相关接口数据，涵盖举报明细、待审帖子案件、仪表盘统计、用户治理列表、审核规则配置及申诉队列。
 */
import type { PageViewModel } from './posts';
import type {
  V2ModerationPriority,
  V2ModerationReportReason,
  V2ModerationReportStatus,
  V2ModerationStatus,
  V2ModerationTargetType
} from './v2';

/** 举报原因类型别名。 */
export type ModerationReportReasonVM =
  V2ModerationReportReason;
/** 审核案件状态类型别名。 */
export type ModerationStatusVM = V2ModerationStatus;
/** 单条举报工单处理状态类型别名。 */
export type ModerationReportStatusVM =
  V2ModerationReportStatus;
/** 审核优先级（low/normal/high/urgent）类型别名。 */
export type ModerationPriorityVM = V2ModerationPriority;
/** 被举报资源类型（帖子、评论、用户、群帖、群评）别名。 */
export type ModerationTargetTypeVM =
  V2ModerationTargetType;

/** 单条用户举报记录的视图模型，包含举报目标、证据链接、优先级与处理人信息。 */
export interface ModerationReportVM {
  id: number;
  targetType: ModerationTargetTypeVM;
  targetId: number;
  reporterName: string;
  reporterUsername: string;
  reason: ModerationReportReasonVM;
  description: string;
  evidenceUrl: string | null;
  status: ModerationReportStatusVM;
  priority: ModerationPriorityVM;
  handledByName: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

/** 待审内容（帖子）审核案件视图模型，聚合该内容关联的多条举报、AI 情感风险信号与认领人。 */
export interface ModerationTweetVM {
  id: number;
  caseId: number;
  content: string;
  author: {
    id: number;
    username: string;
    nickname: string;
    avatar: string;
    isVerified?: boolean;
  };
  media?: {
    type: 'image' | 'video';
    url: string;
    thumbnail?: string;
  }[];
  reportCount: number;
  reportReasons: ModerationReportReasonVM[];
  reports: ModerationReportVM[];
  status: ModerationStatusVM;
  priority: ModerationPriorityVM;
  /** 可选 AI 情感分析辅助信号（极性标签与置信度），用于辅助审核员快速评估风险。 */
  sentimentSignal?: {label:'negative'|'neutral'|'positive';confidence:number};
  /** 当前认领并负责处理此案件的审核员信息。 */
  assignedTo?: { id: number; name: string };
  createdAt: string;
  reportedAt: string;
  likes: number;
  retweets: number;
  replies: number;
}

/** 审核中心概览统计数据（各状态队列积压量、当日处理量、平均耗时与申诉通过率）。 */
export interface ModerationStatsVM {
  pending: number;
  approved: number;
  rejected: number;
  flagged: number;
  todayProcessed: number;
  avgProcessMinutes: number;
  openReports: number;
  appealSuccessRate: number;
}

/** 待审内容队列的多条件检索与分页参数。 */
export interface ModerationContentRequestVM {
  q?: string;
  status?: string;
  priority?: string;
  reason?: string;
  dateRange?: string;
  sort?: string;
  page?: number;
  pageSize?: number;
}

/** 举报记录列表的筛选与分页参数。 */
export interface ModerationReportRequestVM {
  status?: string;
  reason?: string;
  targetType?: string;
  page?: number;
  pageSize?: number;
}

/** 用户治理列表的检索、状态过滤与分页参数。 */
export interface ModerationUserRequestVM {
  q?: string;
  status?: string;
  sort?: string;
  page?: number;
  pageSize?: number;
}

/** 后台治理视角下的用户视图模型，额外暴露账号封禁/禁言等生效中的限制信息。 */
export interface ModerationUserVM {
  id: number;
  username: string;
  name: string;
  avatarUrl: string;
  email: string;
  status: string;
  active: boolean;
  verified: boolean;
  followersCount: number;
  postsCount: number;
  likesCount: number;
  reportCount: number;
  /** 当前生效的限制类型（如封禁或禁言）；无限制时为 null。 */
  activeRestriction: string | null;
  /** 限制自动解除的 ISO 时间戳；永久限制或无限制时为 null。 */
  restrictionUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 审核系统动态配置项视图模型；`value` 统一以字符串传输并由 `valueType` 指定解析类型。 */
export interface ModerationSettingVM {
  key: string;
  value: string;
  valueType: 'boolean' | 'number' | 'string';
  label: string;
  description: string;
  updatedAt: string;
}

/** 用户针对账户声明发起的申诉工单视图模型，供管理员审核与回复。 */
export interface ModerationAppealVM {
  id: number;
  statementId: number;
  userId: number;
  userName: string;
  username: string;
  message: string;
  status: 'pending' | 'approved' | 'rejected';
  adminResponse: string;
  createdAt: string;
  updatedAt: string;
}

/** 待审内容分页结果别名。 */
export type ModerationContentPageVM =
  PageViewModel<ModerationTweetVM>;
/** 举报列表分页结果别名。 */
export type ModerationReportPageVM =
  PageViewModel<ModerationReportVM>;
/** 治理用户列表分页结果别名。 */
export type ModerationUserPageVM =
  PageViewModel<ModerationUserVM>;
/** 申诉工单分页结果别名。 */
export type ModerationAppealPageVM =
  PageViewModel<ModerationAppealVM>;
