// AI 对话路由跳转与深链参数校验工具。
// 统一处理 AI 写作/知识库页面的跨平台导航方式，并对 URL 中的 `conversation`
// UUIDv4 查询参数执行严格校验与小写归一化。

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/widgets.dart' show BuildContext;
import 'package:go_router/go_router.dart';

/// 导航至 AI 写作页或知识库会话页。
///
/// Web 端调用 `context.go` 以同步更新浏览器地址栏与历史记录；
/// 原生端调用 `context.push` 以保留页面返回栈。
void openAiConversation(BuildContext context, {bool knowledge = false}) {
  final path = knowledge ? '/ai/knowledge' : '/ai/writing';
  if (kIsWeb) {
    context.go(path);
  } else {
    context.push<void>(path);
  }
}

/// 从路由 `uri` 提取合法的 `conversation` 会话 ID。
///
/// 仅当查询参数中 `conversation` 恰好出现一次且符合 UUIDv4 格式时返回规范化结果，
/// 防止重复同名参数引起路由状态歧义。
String? readAiConversationLink(Uri uri) {
  final values = uri.queryParametersAll['conversation'];
  return values?.length == 1 ? validAiConversationLinkId(values!.single) : null;
}

/// 校验字符串是否为无首尾空白的合法 UUIDv4（RFC 4122 变体位），通过后统一转为小写。
String? validAiConversationLinkId(String value) {
  final valid =
      value.trim() == value &&
      RegExp(
        r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
        caseSensitive: false,
      ).hasMatch(value);
  return valid ? value.toLowerCase() : null;
}
