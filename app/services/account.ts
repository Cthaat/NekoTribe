/**
 * 账号安全与偏好设置前端服务层。
 *
 * 职责与核心流程：
 * - 衔接 `api/v2/users` 与 `api/v2/auth` 接口层，对外暴露面向页面组件的 ViewModel（camelCase）异步方法；
 * - 覆盖个人设置读写、双因素认证（2FA）开启/确认/关闭、账号注销、合规声明查询/操作/申诉，以及登录会话列表与踢出；
 * - 所有 DTO 映射函数负责将服务端下划线字段与分页元信息（`V2ApiMeta`）转换为统一的页面数据结构。
 */
import {
  v2CreateStatementAppeal as apiCreateStatementAppeal,
  v2ConfirmTwoFactorSetup as apiConfirmTwoFactorSetup,
  v2DeleteMe as apiDeleteMe,
  v2DisableTwoFactor as apiDisableTwoFactor,
  v2GetSettings as apiGetSettings,
  v2ListAccountStatements as apiListAccountStatements,
  v2PatchAccountStatement as apiPatchAccountStatement,
  v2PatchSettings as apiPatchSettings,
  v2StartTwoFactorSetup as apiStartTwoFactorSetup
} from '@/api/v2/users';
import {
  v2ListSessions as apiListSessions,
  v2RevokeOtherSessions as apiRevokeOtherSessions,
  v2RevokeSession
} from '@/api/v2/auth';
import type {
  V2AccountStatement,
  V2ApiMeta,
  V2AccountDeletionData,
  V2PagedResult,
  V2SessionItem,
  V2StatementAppealData,
  V2StatementAppealPayload,
  V2StatementStatusData,
  V2TwoFactorConfirmData,
  V2TwoFactorSetupData,
  V2TwoFactorStatusData,
  V2UpdateSettingsPayload,
  V2UpdateStatementPayload,
  V2UserSettings
} from '@/types/v2';
import type { PageViewModel } from '@/types/posts';
import type {
  AccountSettingsVM,
  AccountDeletionFormVM,
  AccountDeletionVM,
  AccountStatementListRequestVM,
  AccountStatementPageVM,
  AccountStatementStatusVM,
  AccountStatementVM,
  RevokedSessionsVM,
  SessionPageVM,
  SessionVM,
  StatementAppealFormVM,
  StatementAppealVM,
  TwoFactorConfirmFormVM,
  TwoFactorConfirmVM,
  TwoFactorDisableFormVM,
  TwoFactorSetupFormVM,
  TwoFactorSetupVM,
  TwoFactorStatusVM,
  UpdateAccountSettingsFormVM,
  UpdateAccountStatementFormVM
} from '@/types/account';

// 直接透传单会话撤销接口，调用方无需额外 ViewModel 转换
export { v2RevokeSession };

/** 将 v2 分页结果与已映射的列表项合并为通用 `PageViewModel`，缺省元信息回退到当前页数据长度。 */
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

/** 将服务端用户隐私、通知与 AI 情感分析配置 DTO 转换为前端账号设置视图模型。 */
function mapSettings(dto: V2UserSettings): AccountSettingsVM {
  return {
    userId: dto.user_id,
    twoFactorEnabled: dto.two_factor_enabled,
    loginAlerts: dto.login_alerts,
    profileVisibility: dto.profile_visibility,
    showOnlineStatus: dto.show_online_status,
    allowDmFromStrangers: dto.allow_dm_from_strangers,
    pushNotificationEnabled: dto.push_notification_enabled,
    emailNotificationEnabled: dto.email_notification_enabled,
    aiSentimentEnabled: dto.ai_sentiment_enabled,
    aiSentimentModelId: dto.ai_sentiment_model_id,
    aiSentimentReturnProbabilities:
      dto.ai_sentiment_return_probabilities,
    aiSentimentIncludeMetadata:
      dto.ai_sentiment_include_metadata,
    aiSentimentTopK: dto.ai_sentiment_top_k,
    updatedAt: dto.updated_at
  };
}

/** 将前端账号设置更新表单字段映射为 v2 PATCH 请求载荷。 */
function mapUpdateSettingsForm(
  form: UpdateAccountSettingsFormVM
): V2UpdateSettingsPayload {
  return {
    login_alerts: form.loginAlerts,
    profile_visibility: form.profileVisibility,
    show_online_status: form.showOnlineStatus,
    allow_dm_from_strangers: form.allowDmFromStrangers,
    push_notification_enabled: form.pushNotificationEnabled,
    email_notification_enabled: form.emailNotificationEnabled,
    ai_sentiment_enabled: form.aiSentimentEnabled,
    ai_sentiment_model_id: form.aiSentimentModelId,
    ai_sentiment_return_probabilities:
      form.aiSentimentReturnProbabilities,
    ai_sentiment_include_metadata:
      form.aiSentimentIncludeMetadata,
    ai_sentiment_top_k: form.aiSentimentTopK
  };
}

/** 将单条账号合规/处罚声明 DTO 转换为前端视图模型（ID 统一转为字符串，空策略码归一化为 undefined）。 */
function mapStatement(
  dto: V2AccountStatement
): AccountStatementVM {
  return {
    id: String(dto.statement_id),
    type: dto.type,
    title: dto.title,
    message: dto.message,
    policy: dto.policy_code || undefined,
    createdAt: dto.created_at,
    status: dto.status
  };
}

/** 将前端合规声明查询条件映射为后端分页及过滤查询参数。 */
function mapStatementListRequest(
  request: AccountStatementListRequestVM
): {
  page?: number;
  page_size?: number;
  status?: string;
  type?: string;
} {
  return {
    page: request.page,
    page_size: request.pageSize,
    status: request.status,
    type: request.type
  };
}

/** 将声明操作表单（如确认/已读）转换为更新载荷。 */
function mapStatementActionForm(
  form: UpdateAccountStatementFormVM
): V2UpdateStatementPayload {
  return {
    action: form.action
  };
}

/** 映射声明状态变更后的回执数据。 */
function mapStatementStatus(
  dto: V2StatementStatusData
): AccountStatementStatusVM {
  return {
    id: dto.statement_id,
    status: dto.status,
    updatedAt: dto.updated_at
  };
}

/** 将声明申诉表单转换为接口载荷。 */
function mapAppealForm(
  form: StatementAppealFormVM
): V2StatementAppealPayload {
  return {
    appeal_message: form.appealMessage
  };
}

/** 映射提交申诉后返回的状态与申诉单号信息。 */
function mapAppeal(
  dto: V2StatementAppealData
): StatementAppealVM {
  return {
    statementId: dto.statement_id,
    status: dto.status,
    appealId: dto.appeal_id,
    appealStatus: dto.appeal_status
  };
}

/** 将登录会话记录 DTO 转换为会话管理列表视图模型。 */
function mapSession(dto: V2SessionItem): SessionVM {
  return {
    id: dto.session_id,
    deviceInfo: dto.device_info,
    ipAddress: dto.ip_address,
    lastAccessedAt: dto.last_accessed_at,
    createdAt: dto.created_at,
    current: dto.is_current
  };
}

/** 映射 2FA 初始化返回的密钥与 TOTP 二维码链接。 */
function mapTwoFactorSetup(
  dto: V2TwoFactorSetupData
): TwoFactorSetupVM {
  return {
    secret: dto.secret,
    otpauthUrl: dto.otpauth_url
  };
}

/** 映射 2FA 启用确认后的开关状态与一次性恢复码列表。 */
function mapTwoFactorConfirm(
  dto: V2TwoFactorConfirmData
): TwoFactorConfirmVM {
  return {
    enabled: dto.enabled,
    recoveryCodes: dto.recovery_codes
  };
}

/** 映射 2FA 禁用或状态查询结果。 */
function mapTwoFactorStatus(
  dto: V2TwoFactorStatusData
): TwoFactorStatusVM {
  return {
    enabled: dto.enabled
  };
}

/** 映射账号永久注销确认回执。 */
function mapAccountDeletion(
  dto: V2AccountDeletionData
): AccountDeletionVM {
  return {
    deleted: dto.deleted,
    userId: dto.user_id
  };
}

/** 获取当前登录用户的账号设置（含 2FA 状态、隐私与 AI 偏好）。 */
export async function v2GetSettings(): Promise<AccountSettingsVM> {
  return mapSettings(await apiGetSettings());
}

/** 局部更新当前用户的账号设置并返回服务端最新快照。 */
export async function v2PatchSettings(
  form: UpdateAccountSettingsFormVM
): Promise<AccountSettingsVM> {
  return mapSettings(await apiPatchSettings(mapUpdateSettingsForm(form)));
}

/** 验证当前密码后发起双因素认证（2FA）绑定流程，返回密钥与 `otpauth://` 链接。 */
export async function v2StartTwoFactorSetup(
  form: TwoFactorSetupFormVM
): Promise<TwoFactorSetupVM> {
  return mapTwoFactorSetup(
    await apiStartTwoFactorSetup({
      password: form.password
    })
  );
}

/** 提交 TOTP 动态码完成 2FA 绑定，返回生效状态与备用恢复码。 */
export async function v2ConfirmTwoFactorSetup(
  form: TwoFactorConfirmFormVM
): Promise<TwoFactorConfirmVM> {
  return mapTwoFactorConfirm(
    await apiConfirmTwoFactorSetup({
      code: form.code
    })
  );
}

/** 校验密码与动态码/恢复码后关闭当前账号的 2FA 保护。 */
export async function v2DisableTwoFactor(
  form: TwoFactorDisableFormVM
): Promise<TwoFactorStatusVM> {
  return mapTwoFactorStatus(
    await apiDisableTwoFactor({
      password: form.password,
      code: form.code
    })
  );
}

/** 校验登录密码与确认文案后永久删除当前账号。 */
export async function v2DeleteMe(
  form: AccountDeletionFormVM
): Promise<AccountDeletionVM> {
  return mapAccountDeletion(
    await apiDeleteMe({
      password: form.password,
      confirmation: form.confirmation
    })
  );
}

/** 分页获取当前账号收到的合规/处置声明列表。 */
export async function v2ListAccountStatements(
  request: AccountStatementListRequestVM = {}
): Promise<AccountStatementPageVM> {
  const result = await apiListAccountStatements(
    mapStatementListRequest(request)
  );
  return mapPageMeta(result, result.items.map(mapStatement));
}

/** 对指定合规声明执行状态动作（如确认知悉）并返回最新状态。 */
export async function v2PatchAccountStatement(
  statementId: number,
  form: UpdateAccountStatementFormVM
): Promise<AccountStatementStatusVM> {
  return mapStatementStatus(
    await apiPatchAccountStatement(
      statementId,
      mapStatementActionForm(form)
    )
  );
}

/** 针对指定合规声明提交申诉理由并返回生成的申诉记录。 */
export async function v2CreateStatementAppeal(
  statementId: number,
  form: StatementAppealFormVM
): Promise<StatementAppealVM> {
  return mapAppeal(
    await apiCreateStatementAppeal(statementId, mapAppealForm(form))
  );
}

/** 分页查询当前账号的活跃登录会话（每页固定 20 条）。 */
export async function v2ListSessions(page = 1): Promise<SessionPageVM> {
  const result = await apiListSessions({ page, page_size: 20 });
  return mapPageMeta(result, result.items.map(mapSession));
}

/** 吊销除当前会话外的全部其他登录设备，返回被吊销的会话数量。 */
export async function v2RevokeOtherSessions(): Promise<RevokedSessionsVM> {
  const result = await apiRevokeOtherSessions();
  return {
    revokedCount: result.revoked_count
  };
}
