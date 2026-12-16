// 全局未读汇总数据契约、接口拉取函数与实时失效提示事件校验器。
// 对 `/api/v2/sync/unread-summary` 响应信封及 WebSocket `unread_summary_invalidated` 事件实行严格白名单结构校验，供 `UnreadSummaryController` 消费。

import '../../../core/network/api_client.dart';

/// 编译期特性开关（`NEKOTRIBE_UNREAD_SUMMARY`），控制是否启用统一未读汇总能力。
const unreadSummaryEnabled = bool.fromEnvironment(
  'NEKOTRIBE_UNREAD_SUMMARY',
  defaultValue: true,
);

/// 全局未读汇总包含的六大业务分类，枚举顺序同时决定汇总弹窗中的展示顺序。
enum UnreadCategory {
  notifications('notifications_unread', 'tab.notifications'),
  direct('dm_unread', 'chat.direct'),
  channels('channel_unread', 'unread.channels'),
  mentions('mentions_unread', 'notification.tab.mentions'),
  invites('group_invites_pending', 'unread.invites'),
  moderation('moderation_pending', 'unread.moderation');

  /// 绑定后端响应字段名 `field` 与前端本地化文案键 `label`。
  const UnreadCategory(this.field, this.label);

  /// 对应 `/api/v2/sync/unread-summary` 中 `data` 的计数字段名。
  final String field;

  /// 对应界面展示名称的国际化资源键。
  final String label;
}

/// 不可变的全局未读汇总快照，保存各分类非负未读数及服务端生成时间 `updatedAt`。
class UnreadSummary {
  const UnreadSummary._(this.counts, this.updatedAt);

  /// 各类别的未读/待处理计数映射（不可变 Map）。
  final Map<UnreadCategory, int> counts;

  /// 服务端生成本次汇总快照的 UTC 时间戳，用于控制器计算缓存剩余 TTL。
  final DateTime updatedAt;

  /// 严格限定 UTC 毫秒级 ISO-8601 时间戳格式（`YYYY-MM-DDTHH:mm:ss.sssZ`）。
  static final _utcMillis = RegExp(
    r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$',
  );

  /// 从完整 HTTP 响应信封解析并校验 `UnreadSummary`；任何多余字段、非法时间或负计数均抛出 `FormatException`。
  factory UnreadSummary.fromEnvelope(Object? envelope) {
    // 严格校验顶层信封恰好包含 4 个约定字段，且 `data` 恰好包含全部分类计数与 `updated_at`。
    if (envelope
        case {
              'code': 200,
              'message': String(),
              'meta': null,
              'data': Map<String, dynamic> data,
            } &&
            final Map body
        when body.length == 4 &&
            data.length == UnreadCategory.values.length + 1) {
      final stamp = data['updated_at'];
      if (stamp is String && _utcMillis.hasMatch(stamp)) {
        final time = DateTime.tryParse(stamp);
        // 通过 `toIso8601String() == stamp` 二次验证日期合法性（排除如 2 月 30 日被自动进位的情况）。
        if (time != null && time.toIso8601String() == stamp) {
          final counts = <UnreadCategory, int>{};
          for (final category in UnreadCategory.values) {
            final count = data[category.field];
            if (count is! int || count < 0) {
              throw const FormatException('Invalid unread count');
            }
            counts[category] = count;
          }
          return UnreadSummary._(Map.unmodifiable(counts), time);
        }
      }
    }
    throw const FormatException('Invalid unread summary');
  }
}

/// 请求 `/api/v2/sync/unread-summary` 获取最新未读汇总，并在信封校验阶段完成严格反序列化。
Future<UnreadSummary> fetchUnreadSummary(ApiClient client) async {
  late UnreadSummary sample;
  await client.request<void>(
    '/api/v2/sync/unread-summary',
    headers: const {'Accept': 'application/json'},
    validateSuccessEnvelope: (envelope) =>
        sample = UnreadSummary.fromEnvelope(envelope),
    decode: (_) {},
  );
  return sample;
}

/// 校验实时通道事件是否为合法的 `unread_summary_invalidated` 失效提示信号。
/// 要求精确 3 个顶层字段、非空 `server_id` 以及位于 JS 安全非负整数区间内的 `timestamp`。
bool isUnreadSummaryHint(Map<String, dynamic> event) {
  if (event case {
    'type': 'unread_summary_invalidated',
    'timestamp': int timestamp,
    'data': {'server_id': String server} && final Map data,
  }) {
    return event.length == 3 &&
        data.length == 1 &&
        server.trim().isNotEmpty &&
        timestamp >= 0 &&
        timestamp <= 9007199254740991;
  }
  return false;
}
