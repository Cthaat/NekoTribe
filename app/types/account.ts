/**
 * 账户管理域前端视图模型（ViewModel）与表单契约定义。
 * 涵盖账户声明与申诉、活跃会话管理、安全/隐私/AI 情感设置、双因素认证（2FA）及账号注销。
 * 上游由服务层将 `v2.ts` 中的蛇形命名接口响应转换为本文件的驼峰视图模型，下游供账户设置页面与相关 Store 消费。
 */
import type { PageViewModel } from './posts';
import type { V2ProfileVisibility } from './v2';

/** 账户声明（违规提醒、政策通知等）视图模型，可选附带用户提交的申诉记录。 */
export interface AccountStatementVM {
  id: string;
  type: string;
  title: string;
  message: string;
  policy?: string;
  createdAt: string;
  status: string;
  /** 关联申诉记录；仅当用户对该声明发起申诉后存在，status 标识审核进度。 */
  appeal?: {
    id: string;
    message: string;
    createdAt: string;
    status: 'pending' | 'approved' | 'rejected';
    response?: string;
  };
}

/** 账户声明列表分页与筛选查询参数（按状态或声明类型过滤）。 */
export interface AccountStatementListRequestVM {
  page?: number;
  pageSize?: number;
  status?: string;
  type?: string;
}

/** 针对单条账户声明可执行的状态流转动作：标为已读/未读、忽略或标记已处理。 */
export type AccountStatementActionVM =
  | 'mark_read'
  | 'mark_unread'
  | 'dismiss'
  | 'resolve';

/** 更新账户声明状态的请求表单。 */
export interface UpdateAccountStatementFormVM {
  action: AccountStatementActionVM;
}

/** 更新账户声明状态后返回的最新状态快照。 */
export interface AccountStatementStatusVM {
  id: number;
  status: string;
  updatedAt: string;
}

/** 针对账户声明提交申诉的表单载荷。 */
export interface StatementAppealFormVM {
  appealMessage: string;
}

/** 提交声明申诉后返回的声明状态与新建申诉记录标识。 */
export interface StatementAppealVM {
  statementId: number;
  status: string;
  appealId: number;
  appealStatus: string;
}

/** 当前账号下的活跃登录会话视图模型；`current` 为 true 表示发起请求的当前设备会话。 */
export interface SessionVM {
  id: string;
  deviceInfo: string;
  ipAddress: string;
  lastAccessedAt: string;
  createdAt: string;
  current: boolean;
}

/** 批量吊销会话接口返回的实际失效会话数量。 */
export interface RevokedSessionsVM {
  revokedCount: number;
}

/** 账户综合设置视图模型，包含安全开关、隐私偏好、通知渠道及 AI 情感分析配置参数。 */
export interface AccountSettingsVM {
  userId: number;
  twoFactorEnabled: boolean;
  loginAlerts: boolean;
  profileVisibility: string;
  showOnlineStatus: boolean;
  allowDmFromStrangers: boolean;
  pushNotificationEnabled: boolean;
  emailNotificationEnabled: boolean;
  /** 是否开启 AI 情感分析辅助能力。 */
  aiSentimentEnabled: boolean;
  /** 指定的情感分析模型 ID；为 null 时使用后端默认模型。 */
  aiSentimentModelId: string | null;
  aiSentimentReturnProbabilities: boolean;
  aiSentimentIncludeMetadata: boolean;
  aiSentimentTopK: number;
  updatedAt: string;
}

/** 账户设置局部更新（PATCH）表单；所有字段可选，仅提交发生变更的配置项。 */
export interface UpdateAccountSettingsFormVM {
  twoFactorEnabled?: boolean;
  loginAlerts?: boolean;
  profileVisibility?: V2ProfileVisibility;
  showOnlineStatus?: boolean;
  allowDmFromStrangers?: boolean;
  pushNotificationEnabled?: boolean;
  emailNotificationEnabled?: boolean;
  aiSentimentEnabled?: boolean;
  aiSentimentModelId?: string | null;
  aiSentimentReturnProbabilities?: boolean;
  aiSentimentIncludeMetadata?: boolean;
  aiSentimentTopK?: number;
}

/** 发起 2FA 绑定初始化时的密码校验表单。 */
export interface TwoFactorSetupFormVM {
  password: string;
}

/** 2FA 绑定初始化返回的 TOTP 密钥与二维码生成用 `otpauth://` URI。 */
export interface TwoFactorSetupVM {
  secret: string;
  otpauthUrl: string;
}

/** 提交一次性 TOTP 验证码以确认开启 2FA 的表单。 */
export interface TwoFactorConfirmFormVM {
  code: string;
}

/** 确认开启 2FA 后的结果，包含仅在本次返回的一次性应急恢复码列表。 */
export interface TwoFactorConfirmVM {
  enabled: boolean;
  recoveryCodes: string[];
}

/** 关闭 2FA 的二次验证表单，需同时校验当前密码与动态验证码。 */
export interface TwoFactorDisableFormVM {
  password: string;
  code: string;
}

/** 当前账号 2FA 开启状态查询结果。 */
export interface TwoFactorStatusVM {
  enabled: boolean;
}

/** 注销账户表单，需同时提供登录密码与防误操作确认文本。 */
export interface AccountDeletionFormVM {
  password: string;
  confirmation: string;
}

/** 账户注销操作完成后的回执。 */
export interface AccountDeletionVM {
  deleted: boolean;
  userId: number;
}

/** 账户声明分页结果别名。 */
export type AccountStatementPageVM =
  PageViewModel<AccountStatementVM>;
/** 活跃登录会话分页结果别名。 */
export type SessionPageVM = PageViewModel<SessionVM>;
