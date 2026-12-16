// 审核中心 v2 领域模型定义：涵盖统计总览、举报工单、待审内容条目（含情绪信号）、
// 用户风控信息、审核配置项与申诉记录及其 JSON 反序列化逻辑。
// 上游由 `ModerationApi` 构造，下游驱动 `ModerationScreen` 各标签页展示与处置流程。
// 关键不变量：除 `_readSentimentSignal` 采用严格结构与区间校验外，其余字段在缺失时回退确定默认值。

import '../../../core/utils/json_utils.dart';
import '../../posts/domain/post_models.dart';
import '../../users/domain/user_models.dart';

/// 审核工作台概览统计数据模型。
///
/// 聚合队列各状态存量、当日处理量、平均耗时（分钟）、未结举报数及 `[0, 1]` 比例形式的申诉成功率。
class V2ModerationStats {
  V2ModerationStats({
    required this.pending,
    required this.approved,
    required this.rejected,
    required this.flagged,
    required this.todayProcessed,
    required this.avgProcessMinutes,
    required this.openReports,
    required this.appealSuccessRate,
  });

  final int pending;
  final int approved;
  final int rejected;
  final int flagged;
  final int todayProcessed;
  final double avgProcessMinutes;
  final int openReports;
  final double appealSuccessRate;

  /// 从审核统计接口 JSON 构造 `V2ModerationStats`，缺失数值统一兜底为 0。
  factory V2ModerationStats.fromJson(Map<String, dynamic> json) {
    return V2ModerationStats(
      pending: toInt(json['pending']) ?? 0,
      approved: toInt(json['approved']) ?? 0,
      rejected: toInt(json['rejected']) ?? 0,
      flagged: toInt(json['flagged']) ?? 0,
      todayProcessed: toInt(json['today_processed']) ?? 0,
      avgProcessMinutes: toDouble(json['avg_process_minutes']) ?? 0,
      openReports: toInt(json['open_reports']) ?? 0,
      appealSuccessRate: toDouble(json['appeal_success_rate']) ?? 0,
    );
  }
}

/// 单条举报工单模型，既用于举报列表页，也嵌套于内容审核条目的举报明细中。
class V2ModerationReport {
  V2ModerationReport({
    required this.reportId,
    required this.targetType,
    required this.targetId,
    this.reporter,
    required this.reason,
    required this.description,
    this.evidenceUrl,
    required this.status,
    required this.priority,
    this.handledBy,
    required this.createdAt,
    required this.updatedAt,
    this.resolvedAt,
  });

  final int reportId;
  final String targetType;
  final int targetId;
  final V2PublicUser? reporter;
  final String reason;
  final String description;
  final String? evidenceUrl;
  final String status;
  final String priority;
  final V2PublicUser? handledBy;
  final String createdAt;
  final String updatedAt;
  final String? resolvedAt;

  /// 从举报接口 JSON 反序列化，优先级缺省回退为 `normal`，可选用户信息仅在为 Map 时解析。
  factory V2ModerationReport.fromJson(Map<String, dynamic> json) {
    return V2ModerationReport(
      reportId: toInt(json['report_id']) ?? 0,
      targetType: toStr(json['target_type']),
      targetId: toInt(json['target_id']) ?? 0,
      reporter: json['reporter'] is Map<String, dynamic>
          ? V2PublicUser.fromJson(json['reporter'] as Map<String, dynamic>)
          : null,
      reason: toStr(json['reason']),
      description: toStr(json['description']),
      evidenceUrl: toStrOrNull(json['evidence_url']),
      status: toStr(json['status']),
      priority: toStr(json['priority'], defaultValue: 'normal'),
      handledBy: json['handled_by'] is Map<String, dynamic>
          ? V2PublicUser.fromJson(json['handled_by'] as Map<String, dynamic>)
          : null,
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
      resolvedAt: toStrOrNull(json['resolved_at']),
    );
  }
}

/// 待审内容的情绪倾向枚举，与服务端 `sentiment_signal.label` 取值一一对应。
enum ModerationSentimentLabel { negative, neutral, positive }

/// 待审内容附带的 AI 情绪信号记录，包含情绪标签与 `0..1` 区间置信度。
typedef ModerationSentimentSignal = ({
  ModerationSentimentLabel label,
  double confidence,
});

/// 严格校验并解析可选的 `sentiment_signal` 载荷。
///
/// 要求载荷恰好包含 `label` 与 `confidence` 两个键，且标签合法、置信度为 `[0, 1]` 内的有限数值；
/// 任何格式或范围异常均返回 `null`，避免错误信号误导审核员。
ModerationSentimentSignal? _readSentimentSignal(Object? raw) {
  // 限制结构恰好为 2 个字段，防止契约漂移或附加脏结构被静默接受。
  if (raw is! Map<String, dynamic> || raw.length != 2) return null;
  final label = switch (raw['label']) {
    'negative' => ModerationSentimentLabel.negative,
    'neutral' => ModerationSentimentLabel.neutral,
    'positive' => ModerationSentimentLabel.positive,
    _ => null,
  };
  final confidence = raw['confidence'];
  // 拒绝 NaN、Infinity 或越出 [0, 1] 概率区间的异常置信度。
  if (label == null ||
      confidence is! num ||
      !confidence.isFinite ||
      confidence < 0 ||
      confidence > 1) {
    return null;
  }
  return (label: label, confidence: confidence.toDouble());
}

/// 内容审核队列单条案件模型。
///
/// 聚合帖子正文、作者资料、媒体附件、举报次数/原因/明细、队列状态与优先级、
/// 当前认领审核员 `assignedTo`、互动统计以及可选的 AI 情绪信号 `sentimentSignal`。
class V2ModerationContentItem {
  V2ModerationContentItem({
    required this.caseId,
    required this.postId,
    required this.content,
    required this.author,
    required this.media,
    required this.reportCount,
    required this.reportReasons,
    required this.reports,
    required this.status,
    required this.priority,
    this.assignedTo,
    required this.createdAt,
    required this.updatedAt,
    required this.reportedAt,
    required this.likesCount,
    required this.retweetsCount,
    required this.repliesCount,
    this.sentimentSignal,
  });

  final int caseId;
  final int postId;
  final String content;
  final V2PublicUser author;
  final List<V2MediaAsset> media;
  final int reportCount;
  final List<String> reportReasons;
  final List<V2ModerationReport> reports;
  final String status;
  final String priority;
  final V2PublicUser? assignedTo;
  final String createdAt;
  final String updatedAt;
  final String reportedAt;
  final int likesCount;
  final int retweetsCount;
  final int repliesCount;
  final ModerationSentimentSignal? sentimentSignal;

  /// 从内容队列接口 JSON 构造案件条目，并委托 `_readSentimentSignal` 解析可选情绪信号。
  factory V2ModerationContentItem.fromJson(Map<String, dynamic> json) {
    return V2ModerationContentItem(
      caseId: toInt(json['case_id']) ?? 0,
      postId: toInt(json['post_id']) ?? 0,
      content: toStr(json['content']),
      author: V2PublicUser.fromJson(toMap(json['author'])),
      media: toList(json['media'], (e) => V2MediaAsset.fromJson(toMap(e))),
      reportCount: toInt(json['report_count']) ?? 0,
      reportReasons: toList(json['report_reasons'], (e) => toStr(e)),
      reports: toList(
        json['reports'],
        (e) => V2ModerationReport.fromJson(toMap(e)),
      ),
      status: toStr(json['status']),
      priority: toStr(json['priority'], defaultValue: 'normal'),
      assignedTo: json['assigned_to'] is Map<String, dynamic>
          ? V2PublicUser.fromJson(json['assigned_to'] as Map<String, dynamic>)
          : null,
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
      reportedAt: toStr(json['reported_at']),
      likesCount: toInt(json['likes_count']) ?? 0,
      retweetsCount: toInt(json['retweets_count']) ?? 0,
      repliesCount: toInt(json['replies_count']) ?? 0,
      sentimentSignal: _readSentimentSignal(json['sentiment_signal']),
    );
  }
}

/// 审核用户管理页展示的用户档案与风控状态模型。
///
/// 除基础身份和互动统计外，记录被举报数 `reportCount` 及当前生效的限制类型 `activeRestriction` 与截止时间。
class V2ModerationUserItem {
  V2ModerationUserItem({
    required this.userId,
    required this.username,
    required this.displayName,
    required this.avatarUrl,
    required this.email,
    required this.status,
    required this.isActive,
    required this.isVerified,
    required this.followersCount,
    required this.postsCount,
    required this.likesCount,
    required this.reportCount,
    this.activeRestriction,
    this.restrictionUntil,
    required this.createdAt,
    required this.updatedAt,
  });

  final int userId;
  final String username;
  final String displayName;
  final String avatarUrl;
  final String email;
  final String status;
  final int isActive;
  final int isVerified;
  final int followersCount;
  final int postsCount;
  final int likesCount;
  final int reportCount;
  final String? activeRestriction;
  final String? restrictionUntil;
  final String createdAt;
  final String updatedAt;

  /// 从审核用户列表 JSON 反序列化，`is_active` 缺省按启用（1）处理。
  factory V2ModerationUserItem.fromJson(Map<String, dynamic> json) {
    return V2ModerationUserItem(
      userId: toInt(json['user_id']) ?? 0,
      username: toStr(json['username']),
      displayName: toStr(json['display_name']),
      avatarUrl: toStr(json['avatar_url']),
      email: toStr(json['email']),
      status: toStr(json['status']),
      isActive: toInt(json['is_active']) ?? 1,
      isVerified: toInt(json['is_verified']) ?? 0,
      followersCount: toInt(json['followers_count']) ?? 0,
      postsCount: toInt(json['posts_count']) ?? 0,
      likesCount: toInt(json['likes_count']) ?? 0,
      reportCount: toInt(json['report_count']) ?? 0,
      activeRestriction: toStrOrNull(json['active_restriction']),
      restrictionUntil: toStrOrNull(json['restriction_until']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

/// 单项审核系统动态配置模型。
///
/// 配置值统一以字符串形式承载，通过 `valueType`（`boolean`/`number`/`string`）决定前端渲染控件。
class V2ModerationSetting {
  V2ModerationSetting({
    required this.key,
    required this.value,
    required this.valueType,
    required this.label,
    required this.description,
    required this.updatedAt,
  });

  final String key;
  final String value;
  final String valueType;
  final String label;
  final String description;
  final String updatedAt;

  /// 返回替换指定字段后的新配置实例，供表单编辑态做不可变状态更新。
  V2ModerationSetting copyWith({
    String? key,
    String? value,
    String? valueType,
    String? label,
    String? description,
    String? updatedAt,
  }) {
    return V2ModerationSetting(
      key: key ?? this.key,
      value: value ?? this.value,
      valueType: valueType ?? this.valueType,
      label: label ?? this.label,
      description: description ?? this.description,
      updatedAt: updatedAt ?? this.updatedAt,
    );
  }

  /// 从审核配置 JSON 反序列化，`value_type` 缺省回退为 `string`。
  factory V2ModerationSetting.fromJson(Map<String, dynamic> json) {
    return V2ModerationSetting(
      key: toStr(json['key']),
      value: toStr(json['value']),
      valueType: toStr(json['value_type'], defaultValue: 'string'),
      label: toStr(json['label']),
      description: toStr(json['description']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

/// 用户申诉工单模型，记录申诉人、关联的审核声明 ID、申诉正文、审批状态及管理员回复。
class V2ModerationAppeal {
  V2ModerationAppeal({
    required this.appealId,
    required this.statementId,
    required this.user,
    required this.appealMessage,
    required this.appealStatus,
    required this.adminResponse,
    required this.createdAt,
    required this.updatedAt,
  });

  final int appealId;
  final int statementId;
  final V2PublicUser user;
  final String appealMessage;
  final String appealStatus;
  final String adminResponse;
  final String createdAt;
  final String updatedAt;

  /// 从申诉接口 JSON 构造 `V2ModerationAppeal`。
  factory V2ModerationAppeal.fromJson(Map<String, dynamic> json) {
    return V2ModerationAppeal(
      appealId: toInt(json['appeal_id']) ?? 0,
      statementId: toInt(json['statement_id']) ?? 0,
      user: V2PublicUser.fromJson(toMap(json['user'])),
      appealMessage: toStr(json['appeal_message']),
      appealStatus: toStr(json['appeal_status']),
      adminResponse: toStr(json['admin_response']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}
