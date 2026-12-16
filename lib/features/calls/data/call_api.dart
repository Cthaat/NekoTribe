// 音视频通话 ICE 服务器（STUN/TURN）配置请求封装。
// 向后端拉取当前通话可用的 ICE 列表与短期凭据，并对返回结构、过期时间、协议一致性
// 及 TURN 必填鉴权字段做严格校验，避免非法或已过期配置注入 WebRTC `RTCPeerConnection`。

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';

/// 通话基础配置 API 客户端。
class CallApi {
  const CallApi(this._client);

  final ApiClient _client;

  /// 获取经过格式、过期时间与协议一致性校验的 STUN/TURN ICE 服务器配置列表。
  Future<List<Map<String, Object>>> iceServers({
    CancelToken? cancelToken,
  }) => _client.requestData(
    ApiPaths.callIceServers,
    cancelToken: cancelToken,
    decode: (raw) {
      const invalid = FormatException('Invalid ICE server configuration');
      // 顶层必须为 Map 且显式包含 expires_at 字段（可为 null 表示无短期 TURN 凭据）。
      if (raw is! Map<String, dynamic> || !raw.containsKey('expires_at')) {
        throw invalid;
      }
      final servers = raw['ice_servers'];
      final expires = raw['expires_at'];
      final deadline = expires is String ? DateTime.tryParse(expires) : null;
      // 限制最多 2 组 ICE 服务器；若携带 expires_at 则必须为尚未过期的合法时间戳。
      if (servers is! List ||
          servers.length > 2 ||
          (expires != null &&
              (deadline == null || !deadline.isAfter(DateTime.now())))) {
        throw invalid;
      }
      return servers.map((server) {
        if (server is! Map<String, dynamic>) throw invalid;
        final urls = server['urls'];
        final user = server['username'];
        final credential = server['credential'];
        // 每组服务器需提供 1..8 条合法 stun/stuns/turn/turns URI。
        if (urls is! List ||
            urls.isEmpty ||
            urls.length > 8 ||
            !urls.every((url) => url is String && _iceUrl.hasMatch(url))) {
          throw invalid;
        }
        // 同一条目内禁止混用 STUN 与 TURN URL，确保鉴权语义明确。
        final turn = (urls.first as String).startsWith('turn');
        if (!urls.every((url) => (url as String).startsWith('turn') == turn)) {
          throw invalid;
        }
        // TURN 中继条目必须伴随未过期的 deadline 以及非空的 username/credential。
        if (turn &&
            (deadline == null ||
                user is! String ||
                user.isEmpty ||
                credential is! String ||
                credential.isEmpty)) {
          throw invalid;
        }
        return <String, Object>{
          'urls': urls.cast<String>(),
          if (turn) 'username': user as String,
          if (turn) 'credential': credential as String,
        };
      }).toList();
    },
  );
}

// 合法 ICE URI 白名单正则：仅允许 stun/stuns/turn/turns 协议且不含空白字符。
final _iceUrl = RegExp(r'^(stuns?|turns?):[^\s]+$');
