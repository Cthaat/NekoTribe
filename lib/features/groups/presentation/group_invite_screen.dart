// 群组邀请码输入、预览与入群确认页面，同时承载无参手工输入邀请码/链接及带路由 `code` 参数直接预览两种入口。
// 通过递增请求序号 `_sequence` 过滤过期异步回调，并在 `groupsApiProvider` 变更（如登录后切换会话）时自动刷新邀请预览。

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/utils/group_invite.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/status_views.dart';
import '../domain/group_models.dart';

/// 群组邀请码预览与加入页面；当 `code` 为 `null` 时展示手工输入表单，非空时自动请求邀请预览。
class GroupInviteScreen extends ConsumerStatefulWidget {
  /// 构造群组邀请页面，可选传入来自路由或深链的邀请码 `code`。
  const GroupInviteScreen({super.key, this.code});

  /// 路由传入的原始邀请码；为 `null` 表示当前处于邀请码输入模式。
  final String? code;

  @override
  ConsumerState<GroupInviteScreen> createState() => _GroupInviteScreenState();
}

/// `GroupInviteScreen` 的状态管理类，负责邀请码规范化、预览加载、入群提交及并发序号防竞态。
class _GroupInviteScreenState extends ConsumerState<GroupInviteScreen> {
  final _input = TextEditingController();
  V2GroupInvitePreview? _preview;
  Object? _error;
  String? _status;
  bool _loading = false;
  bool _joining = false;
  bool _invalidInput = false;

  /// 请求代际序号，用于丢弃客户端切换或重试后迟到的旧预览/入群响应。
  int _sequence = 0;

  @override
  void initState() {
    super.initState();
    if (widget.code != null) unawaited(_load());
  }

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  /// 规范化路由 `widget.code` 并拉取群组邀请预览，同步恢复当前用户在该群组中已有的成员状态。
  Future<void> _load() async {
    final sequence = ++_sequence;
    final code = normalizeGroupInviteCode(widget.code);
    final api = ref.read(groupsApiProvider);
    setState(() {
      _preview = null;
      _error = null;
      _status = null;
      _joining = false;
      _loading = code != null;
      _invalidInput = code == null;
    });
    if (code == null) return;
    try {
      final preview = await api.previewInvite(code);
      if (!mounted || sequence != _sequence) return;
      setState(() {
        // 服务端标记无效或群组 ID 非法时统一按无效邀请码处理，避免展示空壳卡片。
        if (!preview.isValid || preview.group.groupId < 1) {
          _invalidInput = true;
        } else {
          _preview = preview;
          _status = preview.group.membership.status;
        }
        _loading = false;
      });
    } catch (error) {
      if (!mounted || sequence != _sequence) return;
      setState(() {
        _error = error;
        _loading = false;
      });
    }
  }

  /// 解析用户输入栏中的原始邀请码或完整邀请链接，有效则跳转到对应的邀请预览路由。
  void _openInput() {
    final code = parseGroupInviteInput(_input.text);
    if (code == null) {
      setState(() => _invalidInput = true);
      return;
    }
    context.push(groupInviteLocation(code)!);
  }

  /// 使用当前预览对应的群组 ID 与规范化邀请码提交入群请求，并更新成员状态回显。
  Future<void> _join() async {
    final preview = _preview;
    final code = normalizeGroupInviteCode(widget.code);
    // 已有入群请求在途或用户已具备成员状态（含待审/封禁）时禁止重复提交。
    if (_joining || _status != null || preview == null || code == null) return;
    final sequence = _sequence;
    final api = ref.read(groupsApiProvider);
    setState(() {
      _joining = true;
      _error = null;
    });
    try {
      final result = await api.joinGroup(
        preview.group.groupId,
        inviteCode: code,
      );
      if (!mounted || sequence != _sequence) return;
      setState(() => _status = result.status);
    } catch (error) {
      if (!mounted || sequence != _sequence) return;
      setState(() => _error = error);
    } finally {
      if (mounted && sequence == _sequence) setState(() => _joining = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    // 当登录态变化导致 `groupsApiProvider` 更新时，重新拉取预览以同步最新成员身份。
    ref.listen(groupsApiProvider, (previous, next) {
      if (widget.code != null && previous != next) unawaited(_load());
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final preview = _preview;
    final status = _status;
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('group.invite_preview'))),
      body: _loading
          ? const LoadingView()
          : Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 520),
                child: ListView(
                  shrinkWrap: true,
                  padding: const EdgeInsets.all(24),
                  children: [
                    // 路由未携带邀请码时显示手工输入框；否则按预览结果或无效提示渲染。
                    if (widget.code == null) ...[
                      TextField(
                        controller: _input,
                        decoration: InputDecoration(
                          labelText: l10n.t('group.invite_input'),
                          errorText: _invalidInput
                              ? l10n.t('group.invite_invalid')
                              : null,
                        ),
                        onSubmitted: (_) => _openInput(),
                      ),
                      const SizedBox(height: 16),
                      FilledButton(
                        onPressed: _openInput,
                        child: Text(l10n.t('group.invite_preview')),
                      ),
                    ] else if (preview != null) ...[
                      Text(
                        preview.group.name,
                        style: theme.textTheme.headlineSmall,
                      ),
                      if (preview.group.description.isNotEmpty) ...[
                        const SizedBox(height: 8),
                        Text(preview.group.description),
                      ],
                      const SizedBox(height: 12),
                      Text(
                        '${l10n.t('group.invite_from')} ${preview.inviter.displayName.isNotEmpty ? preview.inviter.displayName : preview.inviter.username}',
                      ),
                      if (preview.message?.isNotEmpty == true) ...[
                        const SizedBox(height: 8),
                        Text(preview.message!),
                      ],
                      const SizedBox(height: 16),
                      if (status == null)
                        FilledButton(
                          onPressed: _joining ? null : _join,
                          child: Text(l10n.t('group.join')),
                        )
                      else
                        // 使用实时播报区域提示入群结果（待审批、受限或已加入），改善无障碍读屏体验。
                        Semantics(
                          liveRegion: true,
                          child: Text(
                            l10n.t(switch (status) {
                              'pending' => 'group.invite_pending',
                              'banned' => 'group.invite_unavailable',
                              _ => 'group.invite_joined',
                            }),
                          ),
                        ),
                      // 仅在成员可访问群组（正常或禁言状态）且具备有效 slug 时展示进入群组按钮。
                      if ((status == 'active' || status == 'muted') &&
                          preview.group.slug.isNotEmpty)
                        TextButton(
                          onPressed: () => context.go(
                            '/groups/${Uri.encodeComponent(preview.group.slug)}',
                          ),
                          child: Text(l10n.t('group.invite_open_group')),
                        ),
                    ] else if (_invalidInput)
                      Text(l10n.t('group.invite_invalid')),
                    if (_error case final error?) ...[
                      const SizedBox(height: 12),
                      Semantics(
                        liveRegion: true,
                        child: Text(
                          ErrorView.describe(context, error),
                          style: TextStyle(color: theme.colorScheme.error),
                        ),
                      ),
                      if (preview == null)
                        OutlinedButton(
                          onPressed: _load,
                          child: Text(l10n.t('common.retry')),
                        ),
                    ],
                  ],
                ),
              ),
            ),
    );
  }
}
