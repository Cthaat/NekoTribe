// 用户域仓储层（`UsersRepository`）。
// 作为表现层/Riverpod Provider 与底层 `UsersApi` 之间的统一数据访问边界，
// 负责组装资料局部更新载荷，并在头像上传完成后串行拉取最新 `V2SelfUser` 以保持端侧资料快照同步。

import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';

import '../../../core/network/api_response.dart';
import '../domain/account_usage.dart';
import '../domain/user_models.dart';
import '../domain/security_action.dart';
import 'users_api.dart';

/// 用户业务数据仓储。
///
/// 封装用户资料、头像更新、安全操作（改绑邮箱/2FA/注销）、设置、关系链、声明申诉与互动分析接口。
class UsersRepository {
  UsersRepository(this._api);

  final UsersApi _api;

  /// 拉取当前登录用户的最新完整资料。
  Future<V2SelfUser> getCurrentUser() => _api.getMe();

  /// 获取当前账号 AI 配额与媒体存储用量统计。
  Future<AccountUsage> accountUsage() => _api.accountUsage();

  /// 导出当前账号数据原始字节（支持取消）。
  Future<Uint8List> exportAccount(
    AccountExportFormat format, {
    required CancelToken cancelToken,
  }) => _api.exportAccount(format, cancelToken: cancelToken);

  /// 仅将非空变更字段组装为 PATCH 载荷更新个人资料，避免误覆盖未修改字段。
  Future<V2SelfUser> updateProfile({
    String? displayName,
    String? bio,
    String? location,
    String? website,
    String? phone,
    String? birthDate,
  }) {
    return _api.updateMe({
      if (displayName != null) 'display_name': displayName,
      if (bio != null) 'bio': bio,
      if (location != null) 'location': location,
      if (website != null) 'website': website,
      if (phone != null) 'phone': phone,
      if (birthDate != null) 'birth_date': birthDate,
    });
  }

  /// 上传本地头像文件后立即回查 `getMe()`，向调用方返回含最新 `avatarUrl` 的完整用户实体。
  Future<V2SelfUser> changeAvatarFile(File file) async {
    await _api.uploadAvatarFile(file: file);
    return _api.getMe();
  }

  /// 上传内存头像字节后立即回查 `getMe()`，同步最新完整用户资料（适用于 Web/裁剪后字节流）。
  Future<V2SelfUser> changeAvatarBytes({
    required Uint8List bytes,
    required String fileName,
    String? mimeType,
  }) async {
    await _api.uploadAvatarBytes(
      bytes: bytes,
      fileName: fileName,
      mimeType: mimeType,
    );
    return _api.getMe();
  }

  /// 提交邮箱验证码完成换绑邮箱。
  Future<void> changeEmail({
    required String newEmail,
    required String verificationId,
    required String code,
  }) async {
    await _api.updateEmail(
      newEmail: newEmail,
      verificationId: verificationId,
      code: code,
    );
  }

  /// 执行当前账号永久注销。
  Future<V2AccountDeletionData> deleteAccount({
    required String password,
    required String confirmation,
  }) => _api.deleteMe(password: password, confirmation: confirmation);

  /// 获取当前用户隐私与通知设置。
  Future<V2UserSettings> getSettings() => _api.getSettings();

  /// 局部更新当前用户设置。
  Future<V2UserSettings> updateSettings(Map<String, dynamic> body) =>
      _api.updateSettings(body);

  /// 根据用户 ID 查询公开用户资料。
  Future<V2PublicUser> getUserById(int userId) => _api.getUserById(userId);

  /// 查询指定用户聚合互动分析指标。
  Future<V2UserAnalytics> getUserAnalytics(int userId) =>
      _api.getUserAnalytics(userId);

  /// 查询指定用户近 `days` 天的每日互动指标列表。
  Future<List<V2UserDailyAnalytics>> getUserDailyAnalytics(
    int userId, {
    int days = 14,
  }) => _api.getUserDailyAnalytics(userId, days: days);

  /// 关注目标用户。
  Future<V2Relationship> follow(int userId) => _api.followUser(userId);

  /// 取消关注目标用户。
  Future<V2Relationship> unfollow(int userId) => _api.unfollowUser(userId);

  /// 分页查询目标用户的粉丝列表。
  Future<PagedResult<V2PublicUser>> followers(
    int userId, {
    int page = 1,
    int size = 20,
  }) => _api.getFollowers(userId, page: page, size: size);

  /// 分页查询目标用户的关注列表。
  Future<PagedResult<V2PublicUser>> following(
    int userId, {
    int page = 1,
    int size = 20,
  }) => _api.getFollowing(userId, page: page, size: size);

  /// 分页查询黑名单列表。
  Future<PagedResult<V2PublicUser>> blocks({int page = 1, int size = 20}) =>
      _api.getBlocks(page: page, size: size);

  /// 分页查询屏蔽列表。
  Future<PagedResult<V2PublicUser>> mutes({int page = 1, int size = 20}) =>
      _api.getMutes(page: page, size: size);

  /// 拉黑、解除拉黑、屏蔽与解除屏蔽操作透传。
  Future<void> blockUser(int userId) => _api.blockUser(userId);
  Future<void> unblockUser(int userId) => _api.unblockUser(userId);
  Future<void> muteUser(int userId, {DateTime? expiresAt}) =>
      _api.muteUser(userId, expiresAt: expiresAt);
  Future<void> unmuteUser(int userId) => _api.unmuteUser(userId);

  /// 分页查询账号合规/处罚声明。
  Future<PagedResult<V2AccountStatement>> statements({
    int page = 1,
    int size = 20,
    String? status,
    String? type,
  }) => _api.getStatements(page: page, size: size, status: status, type: type);

  /// 变更单条账号声明状态。
  Future<void> changeStatementStatus(int id, String action) =>
      _api.changeStatementStatus(id, action);

  /// 提交账号声明申诉说明。
  Future<void> submitStatementAppeal(int id, String message) =>
      _api.submitStatementAppeal(id, message);

  /// 按关键词搜索公开用户。
  Future<PagedResult<V2PublicUser>> searchUsers(
    String query, {
    int page = 1,
    int size = 20,
  }) => _api.searchUsers(query, page: page, size: size);

  /// 获取推荐关注用户列表。
  Future<List<V2PublicUser>> recommendations({int limit = 10}) =>
      _api.getRecommendations(limit: limit);

  /// 两步验证（2FA）初始化、确认启用与停用操作。
  Future<V2TwoFactorSetupData> setupTwoFactor({required String password}) =>
      _api.setupTwoFactor(password: password);
  Future<V2TwoFactorConfirmData> confirmTwoFactor({required String code}) =>
      _api.confirmTwoFactor(code: code);
  Future<V2TwoFactorDisabledData> disableTwoFactor({
    required String password,
    required String code,
  }) => _api.disableTwoFactor(password: password, code: code);
}
