// 群组审计日志浏览页面，供群组管理员分页审查成员管理、帖子处置等操作记录。
// 通过 `CancelToken` 与会话变更监听确保账号切换、登出或离页时立即中止在途请求并清空页面状态，防止跨账号泄露敏感审计数据。

import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../domain/group_models.dart';

/// 群组审计日志页面，按页加载指定 `groupId` 的管理审计记录。
class GroupAuditLogScreen extends ConsumerStatefulWidget {
  /// 构造群组审计日志页面，传入待查询的目标群组 ID。
  const GroupAuditLogScreen({super.key, required this.groupId});

  /// 当前查看审计日志所属的群组 ID。
  final int groupId;

  @override
  ConsumerState<GroupAuditLogScreen> createState() =>
      _GroupAuditLogScreenState();
}

/// `GroupAuditLogScreen` 的状态管理类，负责分页请求控制、越界范围校验与会话失效保护。
class _GroupAuditLogScreenState extends ConsumerState<GroupAuditLogScreen> {
  /// 当前在途分页请求的取消令牌，同时兼作加载中标志。
  CancelToken? _current;

  /// 注销会话变更监听器的回调句柄。
  late final VoidCallback _stopListening;
  List<V2GroupAuditEntry> _items = [];
  int _page = 1;
  bool _next = false, _failed = false, _expired = false;

  @override
  void initState() {
    super.initState();
    // 监听登录态变更：一旦发生账号切换或登出，立即取消在途请求并将视图锁定为已过期状态。
    _stopListening = ref.read(tokenStoreProvider).listenSessionChanges(() {
      _current?.cancel();
      if (!mounted) return;
      setState(() {
        _current = null;
        _items = [];
        _next = false;
        _expired = true;
      });
    });
    _load(1);
  }

  @override
  void dispose() {
    _stopListening();
    _current?.cancel();
    super.dispose();
  }

  /// 加载指定页码的审计日志；利用本地 `request` 令牌比对屏蔽过期响应，并校验每条记录归属当前群组。
  Future<void> _load(int page) async {
    // 若已有请求在途或当前会话已失效，忽略重复触发。
    if (_current != null || _expired) return;
    final request = CancelToken();
    setState(() {
      _current = request;
      _page = page;
      _items = [];
      _next = false;
      _failed = false;
    });
    try {
      final result = await ref
          .read(groupsApiProvider)
          .auditLogs(widget.groupId, page: page, cancelToken: request);
      // 仅当页面仍挂载且令牌未因会话变更/取消而替换时才提交状态。
      if (!mounted || _current != request) return;
      // 强校验返回条目的群组归属，防范后端或缓存错位导致跨群审计日志混入。
      if (result.items.any((entry) => entry.groupId != widget.groupId)) {
        throw const FormatException('Invalid audit scope');
      }
      setState(() {
        _current = null;
        _items = result.items;
        _next = result.hasNext;
      });
    } catch (_) {
      if (!mounted || _current != request) return;
      setState(() {
        _current = null;
        _failed = true;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    String label(String key) => l10n.t('group.audit.$key');
    String idLabel(String key, int id) => label(key).replaceAll('{id}', '$id');
    return Scaffold(
      appBar: AppBar(title: Text(label('title'))),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          // 顶部状态区：按加载中 -> 会话失效 -> 加载失败 -> 空数据的优先级互斥提示。
          if (_current != null)
            const LinearProgressIndicator()
          else if (_expired)
            Text(label('expired'))
          else if (_failed)
            Text(label('failed'))
          else if (_items.isEmpty)
            Text(label('empty')),
          for (final entry in _items)
            Card(
              child: ExpansionTile(
                key: ValueKey(entry.id),
                title: Text(entry.action),
                subtitle: Text(
                  '${idLabel('actor', entry.actorId)}\n${entry.createdAt}',
                ),
                children: [
                  if (entry.targetUserId case final id?)
                    ListTile(title: Text(idLabel('user', id))),
                  if (entry.targetPostId case final id?)
                    ListTile(title: Text(idLabel('post', id))),
                  if (entry.targetCommentId case final id?)
                    ListTile(title: Text(idLabel('comment', id))),
                  // 原始字符串直接展示，结构化 Map/List 详情则缩进格式化为可读 JSON。
                  if (entry.details case final details?)
                    Padding(
                      padding: const EdgeInsets.all(16),
                      child: SelectableText(
                        details is String
                            ? details
                            : const JsonEncoder.withIndent(
                                '  ',
                              ).convert(details),
                      ),
                    ),
                ],
              ),
            ),
          // 仅在会话有效且无在途请求时显示重试与翻页按钮。
          if (!_expired && _current == null)
            Wrap(
              spacing: 8,
              children: [
                if (_failed)
                  OutlinedButton(
                    onPressed: () => _load(_page),
                    child: Text(label('retry')),
                  ),
                if (_page > 1)
                  OutlinedButton(
                    onPressed: () => _load(_page - 1),
                    child: Text(label('previous')),
                  ),
                if (_next)
                  OutlinedButton(
                    onPressed: () => _load(_page + 1),
                    child: Text(label('next')),
                  ),
              ],
            ),
        ],
      ),
    );
  }
}
