// 群组邀请码规范化、应用内邀请路由构造与分享链接解析工具。
// 同时兼容纯邀请码输入和完整的 `http(s)://.../groups/invite/<CODE>` 链接，
// 供加入群组表单及深链导航逻辑复用。

/// 规范化原始群组邀请码：去除首尾空白、校验 1~32 位字母数字并统一转为大写。
String? normalizeGroupInviteCode(String? raw) {
  final code = raw?.trim();
  if (code == null || !RegExp(r'^[a-zA-Z0-9]{1,32}$').hasMatch(code)) {
    return null;
  }
  return code.toUpperCase();
}

/// 根据邀请码生成应用内群组邀请路由 `/groups/invite/<CODE>`；非法邀请码返回 `null`。
String? groupInviteLocation(String? raw) {
  final code = normalizeGroupInviteCode(raw);
  return code == null ? null : '/groups/invite/$code';
}

/// 从用户粘贴的邀请码或完整邀请 URL 中提取规范化后的邀请码。
///
/// 优先尝试按裸邀请码解析；否则要求为带主机的 `http`/`https` 地址，
/// 且路径末尾三段匹配 `.../groups/invite/<CODE>`（兼容部署在子路径前缀下的 Web 端）。
String? parseGroupInviteInput(String raw) {
  final originalCode = normalizeGroupInviteCode(raw);
  if (originalCode != null) return originalCode;
  final uri = Uri.tryParse(raw.trim());
  if (uri == null ||
      !uri.hasAuthority ||
      (uri.scheme != 'https' && uri.scheme != 'http')) {
    return null;
  }
  final parts = uri.pathSegments;
  if (parts.length < 3 ||
      parts[parts.length - 3] != 'groups' ||
      parts[parts.length - 2] != 'invite') {
    return null;
  }
  return normalizeGroupInviteCode(parts.last);
}
