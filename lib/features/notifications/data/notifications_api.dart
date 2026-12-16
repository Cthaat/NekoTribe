// 通知模块数据层 API 客户端，封装通知分页列表、未读总数统计、已读状态维护、软删除与恢复等 V2 接口。
// 对单条已读、删除与恢复响应实施严格的字段与信封校验，避免异常服务端回执导致前端通知状态失真。

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/notification_models.dart';

/// 通知系统后端接口访问客户端。
class NotificationsApi {
  /// 使用共享的 `ApiClient` 实例构造通知 API 客户端。
  NotificationsApi(this._client);

  final ApiClient _client;

  /// 分页查询当前用户的通知列表，支持按类型、仅未读与是否显示已软删除条目筛选。
  Future<PagedResult<V2Notification>> list({
    int page = 1,
    int size = 20,
    String? type,
    bool? unreadOnly,
    bool showDeleted = false,
  }) {
    final query = <String, dynamic>{'page': page, 'page_size': size};
    if (type != null) query['type'] = type;
    if (unreadOnly != null) query['unread_only'] = unreadOnly;
    if (showDeleted) query['show_deleted'] = true;
    return _client.requestPaged<V2Notification>(
      ApiPaths.notifications,
      query: query,
      decodeItem: (item) => V2Notification.fromJson(toMap(item)),
    );
  }

  /// 获取未读通知总数：仅请求 1 条未读记录以最小开销换取分页元数据中的 `total`。
  Future<int> unreadCount() async {
    final page = await list(page: 1, size: 1, unreadOnly: true);
    return page.total;
  }

  /// 将指定的通知 ID 列表批量标记为已读；空列表直接返回不发起网络请求。
  Future<void> markRead(List<int> ids) async {
    if (ids.isEmpty) return;
    await _client.request<void>(
      ApiPaths.notificationsReadStatus,
      method: 'PUT',
      data: {'notification_ids': ids, 'is_read': true},
      decode: (_) {},
    );
  }

  /// 更新单条通知的已读/未读状态，并严格核验回执的 `notification_id`、`is_read` 与 `read_at` 一致性。
  Future<void> setReadStatus({
    required int notificationId,
    required bool isRead,
  }) async {
    await _client.request<void>(
      '${ApiPaths.notifications}/$notificationId/read-status',
      method: 'PUT',
      data: {'is_read': isRead},
      decode: (data) {
        // 已读回执要求 `is_read == 1` 且 `read_at` 为非空时间戳；未读回执要求 `is_read == 0` 且 `read_at == null`。
        if (data is! Map<String, Object?> ||
            data['notification_id'] != notificationId ||
            data['is_read'] != (isRead ? 1 : 0) ||
            !data.containsKey('read_at') ||
            (isRead ? data['read_at'] is! String : data['read_at'] != null)) {
          throw const FormatException('Invalid notification read response');
        }
      },
    );
  }

  /// 将当前用户的全部未读通知一键标记为已读。
  Future<void> markAllRead() async {
    await _client.request<void>(
      ApiPaths.notificationsReadStatus,
      method: 'PUT',
      data: {'is_read': true},
      decode: (_) {},
    );
  }

  /// 软删除指定通知，并在 `validateSuccessEnvelope` 阶段校验完整顶层响应信封。
  Future<void> deleteNotification(int id) async {
    await _client.request<void>(
      '${ApiPaths.notifications}/$id',
      method: 'DELETE',
      decode: (_) {},
      validateSuccessEnvelope: (value) {
        // 核验删除成功信封的精确状态码、提示文案以及空的 `data`/`meta` 契约。
        if (value is! Map<String, Object?> ||
            value['code'] != 200 ||
            value['message'] != 'notification deleted' ||
            !value.containsKey('data') ||
            value['data'] != null ||
            !value.containsKey('meta') ||
            value['meta'] != null) {
          throw const FormatException('Invalid notification delete response');
        }
      },
    );
  }

  /// 恢复已软删除的通知，并校验回执中的 `notification_id` 匹配且 `deleted_at` 已置空。
  Future<void> restoreNotification(int id) async {
    await _client.request<void>(
      '${ApiPaths.notifications}/$id/restore-status',
      method: 'PUT',
      decode: (data) {
        if (data is! Map<String, Object?> ||
            data['notification_id'] != id ||
            !data.containsKey('deleted_at') ||
            data['deleted_at'] != null) {
          throw const FormatException('Invalid notification restore response');
        }
      },
    );
  }
}
