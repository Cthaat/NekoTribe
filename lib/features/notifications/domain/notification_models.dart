// 通知领域 V2 数据模型及实时通知辅助工具。
// 提供通知类 WebSocket 事件类型白名单、安全目标资源 ID 解析以及 `V2Notification` 实体反序列化与局部副本更新能力。

import '../../../core/utils/json_utils.dart';
import '../../users/domain/user_models.dart';

/// 判断实时通道推送的事件 `type` 是否属于通知生命周期相关事件（创建、已读更新、删除、恢复）。
bool isNotificationRealtimeEvent(Object? type) => const {
  'notification_created',
  'notification_read_status_updated',
  'notifications_read_status_updated',
  'notification_deleted',
  'notification_restored',
}.contains(type);

/// 将通知中的 `resource_id` 规范解析为 JS 安全正整数；非法字符串、小数或越界数字均返回 `null`。
int? notificationTargetId(Object? value) {
  // 兼容服务端以数字字符串形式下发的正整数 ID（不允许前导零或首尾空白）。
  if (value is String &&
      value.trim() == value &&
      RegExp(r'^[1-9][0-9]{0,15}$').hasMatch(value)) {
    value = int.tryParse(value);
  }
  // 仅接受 [1, 2^53 - 1] 区间内的精确整数，防止后续按 ID 拼接路由时产生畸形路径。
  if (value is! num ||
      !(value >= 1 && value <= 9007199254740991) ||
      value != value.truncate()) {
    return null;
  }
  return value.toInt();
}

/// 通知列表项 V2 实体模型，包含通知内容、跳转目标资源、优先级、已读/软删除标记及触发者信息。
class V2Notification {
  /// 构造通知实体。
  V2Notification({
    required this.notificationId,
    required this.type,
    required this.title,
    required this.message,
    this.resourceType,
    this.resourceId,
    required this.priority,
    required this.isRead,
    this.readAt,
    this.deletedAt,
    this.actor,
    this.metadata,
    required this.createdAt,
  });

  final int notificationId;
  final String type;
  final String title;
  final String message;
  final String? resourceType;
  final int? resourceId;
  final String priority;
  final int isRead;
  final String? readAt;
  final String? deletedAt;
  final V2PublicUser? actor;
  final dynamic metadata;
  final String createdAt;

  /// 当前通知是否已读（服务端使用整数 `1`/`0` 表示）。
  bool get readFlag => isRead == 1;

  /// 当前通知是否已被软删除（依据非空 `deletedAt` 时间戳判定）。
  bool get isDeleted => deletedAt != null && deletedAt!.isNotEmpty;

  /// 从通知接口 JSON 反序列化实体，其中 `resource_id` 经 `notificationTargetId` 做安全整型过滤。
  factory V2Notification.fromJson(Map<String, dynamic> json) {
    return V2Notification(
      notificationId: toInt(json['notification_id']) ?? 0,
      type: toStr(json['type']),
      title: toStr(json['title']),
      message: toStr(json['message']),
      resourceType: toStrOrNull(json['resource_type']),
      resourceId: notificationTargetId(json['resource_id']),
      priority: toStr(json['priority'], defaultValue: 'normal'),
      isRead: toInt(json['is_read']) ?? 0,
      readAt: toStrOrNull(json['read_at']),
      deletedAt: toStrOrNull(json['deleted_at']),
      actor: json['actor'] is Map<String, dynamic>
          ? V2PublicUser.fromJson(json['actor'] as Map<String, dynamic>)
          : null,
      metadata: json['metadata'],
      createdAt: toStr(json['created_at']),
    );
  }

  /// 生成更新了已读状态或删除时间戳的通知副本，用于本地列表乐观/回执刷新。
  V2Notification copyWith({int? isRead, String? readAt, String? deletedAt}) {
    return V2Notification(
      notificationId: notificationId,
      type: type,
      title: title,
      message: message,
      resourceType: resourceType,
      resourceId: resourceId,
      priority: priority,
      isRead: isRead ?? this.isRead,
      readAt: readAt ?? this.readAt,
      deletedAt: deletedAt ?? this.deletedAt,
      actor: actor,
      metadata: metadata,
      createdAt: createdAt,
    );
  }
}
