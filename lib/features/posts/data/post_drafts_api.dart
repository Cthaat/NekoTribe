// 云端帖子草稿 REST API 客户端：负责草稿游标分页查询、创建/更新、定时发布、
// 取消定时、立即发布与删除，并在解码层严格校验分页单调性、作用域隔离及写回执状态一致性。

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/post_draft.dart';

/// 云端草稿游标分页响应：`cursor` 为下一页请求的 `before_id`，无更多数据时为 `null`。
typedef PostDraftPage = ({List<V2PostDraft> items, int? cursor});

/// 云端帖子草稿接口客户端，所有请求均强制要求 `CancelToken` 以支持页面销毁或切换时取消在途调用。
class PostDraftsApi {
  PostDraftsApi(this._client);

  final ApiClient _client;

  /// 按 `beforeId` 游标分页查询云端草稿；`groupId` 可选过滤圈子作用域（`0` 表示非圈子草稿）。
  ///
  /// 解码时会强制校验：列表内草稿 ID 严格递减且小于 `beforeId`、每条草稿归属请求的 `groupId`、
  /// 以及非空 `next_before_id` 必须等于末项 ID，防止脏响应破坏分页状态机。
  Future<PostDraftPage> list({
    int? groupId,
    int? beforeId,
    required CancelToken cancel,
  }) => _client.requestData<PostDraftPage>(
    ApiPaths.usersMeDrafts,
    query: {
      if (groupId != null) 'group_id': groupId,
      if (beforeId != null) 'before_id': beforeId,
    },
    cancelToken: cancel,
    decode: (raw) {
      final data = toMap(raw);
      final entries = data['items'];
      final cursor = data['next_before_id'];
      if (entries is! List ||
          (cursor != null && !V2PostDraft.validId(cursor))) {
        throw const FormatException('Invalid draft page');
      }
      final items = entries
          .map((row) => V2PostDraft.fromJson(toMap(row)))
          .toList();
      // 校验游标单调递减与作用域隔离，避免跨圈子数据混入或翻页死循环。
      var previousId = beforeId;
      for (final draft in items) {
        if ((previousId != null && draft.id >= previousId) ||
            (groupId != null && (draft.payload.groupId ?? 0) != groupId)) {
          throw const FormatException('Invalid draft page scope');
        }
        previousId = draft.id;
      }
      // 若服务端返回下一页游标，列表不能为空且游标必须精确指向末条记录 ID。
      if (cursor != null && (items.isEmpty || cursor != items.last.id)) {
        throw const FormatException('Invalid draft page cursor');
      }
      return (items: items, cursor: cursor as int?);
    },
  );

  /// 新建（`id == null` 时 POST）或覆盖保存（`id != null` 时 PUT）云端草稿。
  Future<V2PostDraft> save(
    V2PostDraftInput input, {
    int? id,
    required CancelToken cancel,
  }) => _write(
    id: id,
    method: id == null ? 'POST' : 'PUT',
    input: input.toJson(),
    groupId: input.groupId,
    status: PostDraftStatus.draft,
    cancel: cancel,
  );

  /// 将草稿设置为在 UTC 时间 `at` 定时发布，并期望服务端回执状态跃迁为 `scheduled`。
  Future<V2PostDraft> schedule(
    V2PostDraft draft,
    DateTime at, {
    required CancelToken cancel,
  }) => _write(
    id: draft.id,
    suffix: '/schedule',
    method: 'PUT',
    input: {'scheduled_at': at.toUtc().toIso8601String()},
    groupId: draft.payload.groupId,
    status: PostDraftStatus.scheduled,
    cancel: cancel,
  );

  /// 取消草稿的定时发布计划，期望回执状态回退为普通 `draft`。
  Future<V2PostDraft> unschedule(
    V2PostDraft draft, {
    required CancelToken cancel,
  }) => _write(
    id: draft.id,
    suffix: '/schedule',
    method: 'DELETE',
    groupId: draft.payload.groupId,
    status: PostDraftStatus.draft,
    cancel: cancel,
  );

  /// 立即发布指定草稿，期望回执状态跃迁为 `published` 且附带有效 `publishedPostId`。
  Future<V2PostDraft> publish(
    V2PostDraft draft, {
    required CancelToken cancel,
  }) => _write(
    id: draft.id,
    suffix: '/publish',
    method: 'POST',
    groupId: draft.payload.groupId,
    status: PostDraftStatus.published,
    cancel: cancel,
  );

  /// 删除指定云端草稿；校验响应体 `data` 为 `null` 以确认服务端返回标准删除回执。
  Future<void> remove(int id, {required CancelToken cancel}) async {
    await _client.request<void>(
      '${ApiPaths.usersMeDrafts}/$id',
      method: 'DELETE',
      cancelToken: cancel,
      decode: (data) {
        if (data != null) {
          throw const FormatException('Invalid draft delete receipt');
        }
      },
    );
  }

  /// 统一的草稿写操作执行器：校验回执中的 `id`、目标 `status` 及 `groupId` 与请求预期一致。
  Future<V2PostDraft> _write({
    int? id,
    String suffix = '',
    required String method,
    Map<String, Object?>? input,
    required int? groupId,
    required PostDraftStatus status,
    required CancelToken cancel,
  }) => _client.requestData<V2PostDraft>(
    '${ApiPaths.usersMeDrafts}${id == null ? '' : '/$id'}$suffix',
    method: method,
    data: input,
    cancelToken: cancel,
    decode: (data) {
      final draft = V2PostDraft.fromJson(toMap(data));
      // 防止代理或异常响应返回其他草稿/错误状态导致本地编辑器绑定错位。
      if ((id != null && draft.id != id) ||
          draft.status != status ||
          draft.payload.groupId != groupId) {
        throw const FormatException('Invalid post draft receipt');
      }
      return draft;
    },
  );
}
