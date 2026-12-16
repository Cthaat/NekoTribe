// 用户域 REST API 客户端（数据层）。
// 覆盖当前用户资料/头像/设置/用量/数据导出/邮箱变更/注销/2FA、个人主页置顶帖、
// 社交关系（关注/拉黑/屏蔽）、账号违规声明与申诉，以及用户数据分析接口。
// 供 `UsersRepository` 及相关控制器调用；关键敏感端点（当前用户、邮箱变更、设置、安全操作）均启用严格响应信封校验。

import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:mime/mime.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../../posts/domain/post_models.dart';
import '../domain/account_usage.dart';
import '../domain/user_models.dart';
import '../domain/email_change.dart';
import '../domain/security_action.dart';

/// 用户与账号安全相关后端接口封装。
class UsersApi {
  UsersApi(this._client);

  final ApiClient _client;

  /// 获取当前账号 AI 配额、媒体存储空间与历史会话数统计。
  Future<AccountUsage> accountUsage() => _client.requestData(
    ApiPaths.usersMeUsage,
    decode: decodeAccountUsage,
  );

  /// 获取指定用户主页的置顶帖子；未设置置顶时返回 `null`。
  ///
  /// 严格校验 `data` 仅含 `post` 键，且返回帖子的 `post_id` 合法、作者与目标 `userId` 一致。
  Future<V2Post?> getPinnedPost(
    int userId, {
    required CancelToken cancelToken,
  }) => _client.requestData<V2Post?>(
    '${ApiPaths.users}/$userId/pinned-post',
    cancelToken: cancelToken,
    decode: (value) {
      final data = toMap(value);
      if (data.length != 1 || !data.containsKey('post')) {
        throw const FormatException('Invalid profile pin response');
      }
      if (data['post'] == null) return null;
      final post = toMap(data['post']);
      final id = post['post_id'];
      // 校验置顶帖 ID 处于 JS 安全正整数范围且归属目标用户，防止错误数据混入主页。
      if (id is! int ||
          id < 1 ||
          id > 9007199254740991 ||
          toMap(post['author'])['user_id'] != userId) {
        throw const FormatException('Invalid pinned profile post');
      }
      return V2Post.fromJson(post);
    },
  );

  /// 将当前用户的指定帖子设为个人主页置顶帖，并核对回执中的 `post_id`。
  Future<void> setPinnedPost(
    int postId, {
    required CancelToken cancelToken,
  }) async {
    await _client.request<void>(
      ApiPaths.usersMePinnedPost,
      method: 'PUT',
      data: {'post_id': postId},
      cancelToken: cancelToken,
      decode: (value) {
        final data = toMap(value);
        if (data.length != 1 ||
            data['post_id'] is! int ||
            data['post_id'] != postId) {
          throw const FormatException('Invalid profile pin receipt');
        }
      },
    );
  }

  /// 取消当前用户的主页置顶帖（要求服务端返回空 `data` 回执）。
  Future<void> clearPinnedPost({required CancelToken cancelToken}) async {
    await _client.request<void>(
      ApiPaths.usersMePinnedPost,
      method: 'DELETE',
      cancelToken: cancelToken,
      decode: (value) {
        if (value != null) {
          throw const FormatException('Invalid profile unpin receipt');
        }
      },
    );
  }

  /// 按指定格式（JSON / Markdown）导出当前账号数据原始字节流，禁用重定向防止导出凭据泄漏。
  Future<Uint8List> exportAccount(
    AccountExportFormat format, {
    required CancelToken cancelToken,
  }) async {
    final response = await _client.raw.get<Uint8List>(
      ApiPaths.usersMeExport,
      queryParameters: {'format': format.name},
      options: Options(responseType: ResponseType.bytes, followRedirects: false),
      cancelToken: cancelToken,
    );
    final data = response.data;
    if (data == null || response.statusCode != 200) {
      throw const FormatException('Missing account export');
    }
    return data;
  }

  /// 获取当前登录用户完整资料，并强制校验信封结构与安全整数范围内的 `user_id`。
  Future<V2SelfUser> getMe() {
    return _client.requestData<V2SelfUser>(
      ApiPaths.usersMe,
      validateSuccessEnvelope: (envelope) {
        if (envelope is! Map<String, Object?> ||
            envelope['code'] is! int ||
            envelope['code'] != 200 ||
            envelope['message'] != 'success' ||
            !envelope.containsKey('meta') ||
            envelope['meta'] != null) {
          throw const FormatException('Invalid current user profile response');
        }
      },
      decode: (data) {
        final json = toMap(data);
        final id = json['user_id'];
        if (id is! int || id <= 0 || id > 9007199254740991) {
          throw const FormatException('Invalid current user profile response');
        }
        return V2SelfUser.fromJson(json);
      },
    );
  }

  /// 增量更新当前登录用户基础资料字段。
  Future<V2SelfUser> updateMe(Map<String, dynamic> body) {
    return _client.requestData<V2SelfUser>(
      ApiPaths.usersMe,
      method: 'PATCH',
      data: body,
      decode: (data) => V2SelfUser.fromJson(toMap(data)),
    );
  }

  /// 提交验证码凭证更换当前账号绑定邮箱，并核对响应邮箱与 `newEmail` 一致。
  Future<V2EmailChangeData> updateEmail({
    required String newEmail,
    required String verificationId,
    required String code,
  }) {
    return _client.requestData<V2EmailChangeData>(
      ApiPaths.usersMeEmail,
      method: 'PATCH',
      data: {
        'new_email': newEmail,
        'verification_id': verificationId,
        'code': code,
      },
      validateSuccessEnvelope: validateEmailChangeEnvelope,
      decode: (data) =>
          V2EmailChangeData.fromJson(data, expectedEmail: newEmail),
    );
  }

  /// 提交密码与确认文案执行账号注销，响应经安全操作信封与删除回执强校验。
  Future<V2AccountDeletionData> deleteMe({
    required String password,
    required String confirmation,
  }) {
    return _client.requestData<V2AccountDeletionData>(
      ApiPaths.usersMe,
      method: 'DELETE',
      data: {'password': password, 'confirmation': confirmation},
      validateSuccessEnvelope: validateSecurityActionEnvelope,
      decode: V2AccountDeletionData.fromJson,
    );
  }

  /// 从本地文件上传用户头像（`PUT /users/me/avatar`）。
  Future<V2AvatarData> uploadAvatarFile({required File file}) async {
    final mime = lookupMimeType(file.path) ?? 'application/octet-stream';
    final form = FormData.fromMap({
      'avatar': await MultipartFile.fromFile(
        file.path,
        filename: file.uri.pathSegments.last,
        contentType: _parseContentType(mime),
      ),
    });
    return _uploadAvatarForm(form);
  }

  /// 从内存字节数组上传用户头像，缺省 MIME 时借助前 16 字节探测文件类型。
  Future<V2AvatarData> uploadAvatarBytes({
    required Uint8List bytes,
    required String fileName,
    String? mimeType,
  }) async {
    final mime =
        mimeType ??
        lookupMimeType(fileName, headerBytes: bytes.take(16).toList()) ??
        'application/octet-stream';
    final form = FormData.fromMap({
      'avatar': MultipartFile.fromBytes(
        bytes,
        filename: fileName,
        contentType: _parseContentType(mime),
      ),
    });
    return _uploadAvatarForm(form);
  }

  // 发送头像 multipart PUT 请求并兼容成功业务码区间 [200, 30000)。
  Future<V2AvatarData> _uploadAvatarForm(FormData form) async {
    final res = await _client.raw.put<dynamic>(
      ApiPaths.usersMeAvatar,
      data: form,
    );
    final body = res.data;
    if (body is Map<String, dynamic> && body['code'] is num) {
      final code = (body['code'] as num).toInt();
      if (code >= 200 && code < 30000) {
        return V2AvatarData.fromJson(toMap(body['data']));
      }
    }
    throw Exception('avatar upload failed: ${res.statusCode}');
  }

  /// 获取当前用户隐私、通知及 AI 情感分析设置，启用严格信封与字段类型校验。
  Future<V2UserSettings> getSettings() {
    return _client.requestData<V2UserSettings>(
      ApiPaths.usersMeSettings,
      validateSuccessEnvelope: validateAccountSettingsEnvelope,
      decode: V2UserSettings.fromJson,
    );
  }

  /// 局部更新当前用户设置并返回服务端确认后的最新完整设置对象。
  Future<V2UserSettings> updateSettings(Map<String, dynamic> body) {
    return _client.requestData<V2UserSettings>(
      ApiPaths.usersMeSettings,
      method: 'PATCH',
      data: body,
      validateSuccessEnvelope: validateAccountSettingsEnvelope,
      decode: V2UserSettings.fromJson,
    );
  }

  /// 分页获取当前用户的黑名单列表。
  Future<PagedResult<V2PublicUser>> getBlocks({int page = 1, int size = 20}) {
    return _client.requestPaged<V2PublicUser>(
      ApiPaths.usersMeBlocks,
      query: {'page': page, 'page_size': size},
      decodeItem: (item) => V2PublicUser.fromJson(toMap(item)),
    );
  }

  /// 分页获取当前用户的屏蔽（静音）用户列表。
  Future<PagedResult<V2PublicUser>> getMutes({int page = 1, int size = 20}) {
    return _client.requestPaged<V2PublicUser>(
      ApiPaths.usersMeMutes,
      query: {'page': page, 'page_size': size},
      decodeItem: (item) => V2PublicUser.fromJson(toMap(item)),
    );
  }

  /// 拉黑指定用户。
  Future<void> blockUser(int userId) async {
    await _client.request<void>(
      '${ApiPaths.usersMeBlocks}/$userId',
      method: 'POST',
      decode: (_) {},
    );
  }

  /// 解除拉黑指定用户。
  Future<void> unblockUser(int userId) async {
    await _client.request<void>(
      '${ApiPaths.usersMeBlocks}/$userId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 屏蔽指定用户；传入 `expiresAt` 时转为 UTC ISO-8601 设置定时解除，否则为永久屏蔽。
  Future<void> muteUser(int userId, {DateTime? expiresAt}) async {
    await _client.request<void>(
      '${ApiPaths.usersMeMutes}/$userId',
      method: 'POST',
      data: expiresAt == null
          ? null
          : {'expires_at': expiresAt.toUtc().toIso8601String()},
      decode: (_) {},
    );
  }

  /// 解除屏蔽指定用户。
  Future<void> unmuteUser(int userId) async {
    await _client.request<void>(
      '${ApiPaths.usersMeMutes}/$userId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 分页查询当前账号的合规/处罚通知声明，支持按 `status` 与 `type` 过滤。
  Future<PagedResult<V2AccountStatement>> getStatements({
    int page = 1,
    int size = 20,
    String? status,
    String? type,
  }) {
    return _client.requestPaged<V2AccountStatement>(
      ApiPaths.usersMeStatements,
      query: {
        'page': page,
        'page_size': size,
        if (status != null) 'status': status,
        if (type != null) 'type': type,
      },
      decodeItem: (item) => V2AccountStatement.fromJson(toMap(item)),
    );
  }

  /// 更新指定账号声明的状态（如确认已读/归档等动作）。
  Future<void> changeStatementStatus(int id, String action) {
    return _client.requestData<void>(
      '${ApiPaths.usersMeStatements}/$id',
      method: 'PATCH',
      data: {'action': action},
      decode: (_) {},
    );
  }

  /// 针对指定账号声明提交申诉理由文本。
  Future<void> submitStatementAppeal(int id, String message) {
    return _client.requestData<void>(
      '${ApiPaths.usersMeStatements}/$id/appeals',
      method: 'POST',
      data: {'appeal_message': message},
      decode: (_) {},
    );
  }

  /// 按用户名获取公开用户资料。
  Future<V2PublicUser> getUserByUsername(String username) {
    return _client.requestData<V2PublicUser>(
      '${ApiPaths.users}/$username',
      decode: (data) => V2PublicUser.fromJson(toMap(data)),
    );
  }

  /// 按数字 ID 获取公开用户资料，前置校验 ID 范围并断言响应中的 `user_id` 与请求一致。
  Future<V2PublicUser> getUserById(int userId) async {
    if (userId <= 0 || userId > 9007199254740991) {
      throw const FormatException('Invalid profile route');
    }
    return _client.requestData<V2PublicUser>(
      '${ApiPaths.users}/$userId',
      decode: (data) {
        final profile = toMap(data);
        final id = profile['user_id'];
        if (id is! int || id <= 0 || id > 9007199254740991 || id != userId) {
          throw const FormatException('Invalid public profile response');
        }
        return V2PublicUser.fromJson(profile);
      },
    );
  }

  /// 获取指定用户的聚合互动统计概览。
  Future<V2UserAnalytics> getUserAnalytics(int userId) {
    return _client.requestData<V2UserAnalytics>(
      '${ApiPaths.users}/$userId/analytics',
      decode: (data) => V2UserAnalytics.fromJson(toMap(data)),
    );
  }

  /// 获取指定用户近 `days` 天的每日互动统计序列（默认 14 天）。
  Future<List<V2UserDailyAnalytics>> getUserDailyAnalytics(
    int userId, {
    int days = 14,
  }) {
    return _client.requestList<V2UserDailyAnalytics>(
      '${ApiPaths.users}/$userId/analytics/daily',
      query: {'days': days},
      decodeItem: (item) => V2UserDailyAnalytics.fromJson(toMap(item)),
    );
  }

  /// 关注指定用户并返回更新后的关系状态。
  Future<V2Relationship> followUser(int userId) {
    return _client.requestData<V2Relationship>(
      '${ApiPaths.users}/$userId/followers',
      method: 'POST',
      decode: (data) => V2Relationship.fromFollowJson(toMap(data)),
    );
  }

  /// 取消关注指定用户并返回更新后的关系状态。
  Future<V2Relationship> unfollowUser(int userId) {
    return _client.requestData<V2Relationship>(
      '${ApiPaths.users}/$userId/followers',
      method: 'DELETE',
      decode: (data) => V2Relationship.fromFollowJson(toMap(data)),
    );
  }

  /// 分页获取指定用户的粉丝列表。
  Future<PagedResult<V2PublicUser>> getFollowers(
    int userId, {
    int page = 1,
    int size = 20,
  }) {
    return _client.requestPaged<V2PublicUser>(
      '${ApiPaths.users}/$userId/followers',
      query: {'page': page, 'page_size': size},
      decodeItem: (item) => V2PublicUser.fromJson(toMap(item)),
    );
  }

  /// 分页获取指定用户的关注列表。
  Future<PagedResult<V2PublicUser>> getFollowing(
    int userId, {
    int page = 1,
    int size = 20,
  }) {
    return _client.requestPaged<V2PublicUser>(
      '${ApiPaths.users}/$userId/following',
      query: {'page': page, 'page_size': size},
      decodeItem: (item) => V2PublicUser.fromJson(toMap(item)),
    );
  }

  /// 按关键词搜索用户（按热度 `popular` 排序分页返回）。
  Future<PagedResult<V2PublicUser>> searchUsers(
    String query, {
    int page = 1,
    int size = 20,
  }) {
    return _client.requestPaged<V2PublicUser>(
      ApiPaths.users,
      query: {'q': query, 'page': page, 'page_size': size, 'sort': 'popular'},
      decodeItem: (item) => V2PublicUser.fromJson(toMap(item)),
    );
  }

  /// 获取推荐关注的用户列表。
  Future<List<V2PublicUser>> getRecommendations({int limit = 10}) {
    return _client.requestList<V2PublicUser>(
      ApiPaths.userRecommendations,
      query: {'limit': limit},
      decodeItem: (item) => V2PublicUser.fromJson(toMap(item)),
    );
  }

  /// 验证密码并初始化 TOTP 两步验证（返回 Base32 密钥与 `otpauth://` 配置 URI）。
  Future<V2TwoFactorSetupData> setupTwoFactor({required String password}) {
    return _client.requestData<V2TwoFactorSetupData>(
      ApiPaths.usersMeTwoFactorSetup,
      method: 'POST',
      data: {'password': password},
      validateSuccessEnvelope: validateSecurityActionEnvelope,
      decode: V2TwoFactorSetupData.fromJson,
    );
  }

  /// 提交首枚 TOTP 验证码正式启用两步验证，返回一次性 10 组恢复码。
  Future<V2TwoFactorConfirmData> confirmTwoFactor({required String code}) {
    return _client.requestData<V2TwoFactorConfirmData>(
      ApiPaths.usersMeTwoFactorConfirm,
      method: 'POST',
      data: {'code': code},
      validateSuccessEnvelope: validateSecurityActionEnvelope,
      decode: V2TwoFactorConfirmData.fromJson,
    );
  }

  /// 核验密码与动态码后停用当前账号的两步验证。
  Future<V2TwoFactorDisabledData> disableTwoFactor({
    required String password,
    required String code,
  }) {
    return _client.requestData<V2TwoFactorDisabledData>(
      ApiPaths.usersMeTwoFactor,
      method: 'DELETE',
      data: {'password': password, 'code': code},
      validateSuccessEnvelope: validateSecurityActionEnvelope,
      decode: V2TwoFactorDisabledData.fromJson,
    );
  }

  // 解析 `type/subtype` MIME 字符串为 `DioMediaType`，异常格式降级为二进制流类型。
  DioMediaType _parseContentType(String mime) {
    final parts = mime.split('/');
    if (parts.length == 2) {
      return DioMediaType(parts[0], parts[1]);
    }
    return DioMediaType('application', 'octet-stream');
  }
}
