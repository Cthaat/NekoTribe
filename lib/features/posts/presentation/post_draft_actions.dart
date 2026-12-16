// 云端草稿操作栏与共享辅助函数：提供草稿时间/状态文案格式化、已发布草稿跳转、
// 危险动作二次确认弹窗，以及嵌入发帖编辑器内的 `PostDraftActions` 组件
// （支持云端保存、定时调度、取消定时、立即发布与会话作用域隔离保护）。

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/utils/group_post_link.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/widgets/status_views.dart';
import '../domain/post_draft.dart';
import 'post_draft_scope.dart';

/// 按当前区域设置将 `date` 转为本地短日期 + 时分字符串。
String draftDateLabel(BuildContext context, DateTime date) {
  final local = date.toLocal();
  return '${MaterialLocalizations.of(context).formatShortDate(local)} '
      '${TimeOfDay.fromDateTime(local).format(context)}';
}

/// 构造草稿状态展示文本：定时态附带触发时间，失败态附带本地化错误原因。
String draftStatusLabel(BuildContext context, V2PostDraft draft) {
  final l10n = AppLocalizations.of(context);
  final status = l10n.t('draft.status.${draft.status.name}');
  final at = draft.scheduledAt;
  if (draft.status == PostDraftStatus.scheduled && at != null) {
    return '$status · ${draftDateLabel(context, at)}';
  }
  final reason = draft.lastError;
  if (draft.status == PostDraftStatus.failed && reason != null) {
    return '$status · ${l10n.t('draft.error.$reason')}';
  }
  return status;
}

/// 跳转到已发布草稿对应的真实帖子详情页（自动区分公共帖子路由与圈子帖子路由）。
void openPublishedDraft(BuildContext context, V2PostDraft draft) {
  final id = draft.publishedPostId;
  if (id == null) return;
  final groupId = draft.payload.groupId;
  context.push(
    groupId == null
        ? '/posts/$id'
        : groupPostLocation((groupId: groupId, postId: id, commentId: null)),
  );
}

/// 弹出草稿关键操作的统一二次确认对话框，用户取消或关闭时返回 `false`。
Future<bool> confirmDraftAction(
  BuildContext context,
  String title,
  String description,
) async {
  final l10n = AppLocalizations.of(context);
  return await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.t(title)),
          content: Text(description),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(l10n.t(title)),
            ),
          ],
        ),
      ) ??
      false;
}

/// 嵌入发帖编辑器的云端草稿操作栏，负责驱动保存、定时、取消定时与立即发布状态机。
///
/// 通过 `PostDraftScope` 绑定首次操作或打开草稿时的登录态与 API 实例，
/// 会话变更后立即取消在途请求并隐藏自身，避免草稿写入错误账号。
class PostDraftActions extends ConsumerStatefulWidget {
  const PostDraftActions({
    super.key,
    this.initial,
    required this.readInput,
    required this.onChanged,
    required this.onWorkingChanged,
    this.enabled = true,
  });

  /// 从草稿箱打开编辑器时传入的初始草稿与绑定作用域；新建帖子时为 `null`。
  final ScopedPostDraft? initial;
  /// 按需从父编辑器读取当前最新草稿表单快照。
  final V2PostDraftInput Function() readInput;
  /// 草稿在服务端状态变更（保存/定时/取消定时/发布）后回调通知父组件同步。
  final ValueChanged<V2PostDraft> onChanged;
  /// 通知父编辑器当前是否正处于草稿网络请求中，以便联动禁用主发帖按钮。
  final ValueChanged<bool> onWorkingChanged;
  final bool enabled;

  @override
  ConsumerState<PostDraftActions> createState() => _PostDraftActionsState();
}

class _PostDraftActionsState extends ConsumerState<PostDraftActions> {
  late PostDraftScope? _scope = widget.initial?.scope;
  late V2PostDraft? _draft = widget.initial?.draft;
  CancelToken? _request;
  String? _message;
  late final VoidCallback _stopSession;

  /// 当前组件已挂载且（若已绑定作用域）其登录会话和 API 实例仍然有效。
  bool get _active => mounted && !(_scope?.isCurrent(ref) == false);

  @override
  void initState() {
    super.initState();
    // 登录态或后端环境变化时立即取消在途草稿请求并触发重建隐藏操作栏。
    _stopSession = ref.read(tokenStoreProvider).listenSessionChanges(() {
      if (!mounted || _scope == null || _active) return;
      _request?.cancel();
      setState(() {});
    });
  }

  @override
  void dispose() {
    _stopSession();
    _request?.cancel();
    super.dispose();
  }

  /// 互斥执行单次草稿异步操作：检查登录态、延迟初始化作用域、托管 `CancelToken` 及工作态回调。
  Future<void> _run(
    Future<void> Function(PostDraftScope scope, CancelToken request) operation,
  ) async {
    if (!widget.enabled || _request != null || !_active) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final scope = _scope ??= PostDraftScope(ref);
    if (!scope.isCurrent(ref)) return;
    final token = CancelToken();
    setState(() {
      _request = token;
      _message = null;
    });
    widget.onWorkingChanged(true);
    try {
      await operation(scope, token);
    } catch (error) {
      if (_active) {
        setState(() => _message = ErrorView.describe(context, error));
      }
    } finally {
      if (_active && identical(token, _request)) {
        setState(() => _request = null);
        widget.onWorkingChanged(false);
      }
    }
  }

  /// 记录最新草稿状态并向父编辑器派发变更通知。
  void _record(V2PostDraft draft) {
    if (!_active) return;
    setState(() => _draft = draft);
    widget.onChanged(draft);
  }

  /// 在操作栏上方展示一条本地化状态或校验错误提示。
  void _showError(String key) {
    setState(() => _message = AppLocalizations.of(context).t(key));
  }

  /// 仅在草稿尚未持久化、载荷相对上次云端版本有改动或 `force == true` 时才调用保存接口，
  /// 用于定时/发布前的隐式同步，避免无谓写请求（注意 `PUT` 也会重置定时态，故跳过未修改草稿尤为关键）。
  Future<V2PostDraft> _saveIfChanged(
    PostDraftScope scope,
    CancelToken request,
    V2PostDraftInput input, {
    bool force = false,
  }) async {
    final current = _draft;
    if (!force && current != null && current.payload.matches(input)) {
      return current;
    }
    final saved = await scope.api.save(input, id: current?.id, cancel: request);
    _record(saved);
    return saved;
  }

  /// 保存云端草稿；若当前草稿已处于定时状态，会先二次确认（重新保存会撤销既有定时计划）。
  Future<void> _save() async {
    if (!_active) return;
    final input = widget.readInput();
    if (!input.canSave) {
      _showError('draft.invalid');
      return;
    }
    if (_draft?.status == PostDraftStatus.scheduled &&
        !await confirmDraftAction(
          context,
          'draft.save',
          AppLocalizations.of(context).t('draft.confirm_save'),
        )) {
      return;
    }
    if (!_active) return;
    await _run((scope, request) async {
      await _saveIfChanged(scope, request, input, force: true);
      if (_active) _showError('draft.saved');
    });
  }

  /// 选择未来日期时间并设置定时发布：额外校验所选时间晚于当前时刻且早于附带投票的截止时间。
  Future<void> _schedule() async {
    if (!_active) return;
    final input = widget.readInput();
    if (!input.canPublish) {
      _showError('draft.not_publishable');
      return;
    }
    final now = DateTime.now();
    final existing = _draft?.scheduledAt?.toLocal();
    // 若已有未来定时则默认选中它，否则默认建议一小时后。
    final initial = existing != null && existing.isAfter(now)
        ? existing
        : now.add(const Duration(hours: 1));
    final date = await showDatePicker(
      context: context,
      firstDate: now,
      initialDate: initial,
      lastDate: DateTime(9999, 12, 31),
    );
    if (!_active || date == null) return;
    final time = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.fromDateTime(initial),
    );
    if (!_active || time == null) return;
    final at = DateTime(
      date.year,
      date.month,
      date.day,
      time.hour,
      time.minute,
    );
    if (!at.isAfter(DateTime.now())) {
      _showError('draft.future_date');
      return;
    }
    // 防止定时发布触发时附带的投票早已过期关闭。
    if (input.poll case final poll? when !poll.closesAt.isAfter(at)) {
      _showError('draft.before_poll');
      return;
    }
    final l10n = AppLocalizations.of(context);
    final confirmed = await confirmDraftAction(
      context,
      'draft.schedule',
      l10n
          .t('draft.confirm_schedule')
          .replaceFirst('{date}', draftDateLabel(context, at)),
    );
    if (!_active || !confirmed) return;
    await _run((scope, request) async {
      // 先确保最新编辑内容已入库再提交定时调度。
      final draft = await _saveIfChanged(scope, request, input);
      if (!_active) return;
      _record(await scope.api.schedule(draft, at, cancel: request));
    });
  }

  /// 二次确认后将草稿先同步保存再立即发布为正式帖子。
  Future<void> _publish() async {
    if (!_active) return;
    final input = widget.readInput();
    if (!input.canPublish) {
      _showError('draft.not_publishable');
      return;
    }
    final confirmed = await confirmDraftAction(
      context,
      'draft.publish',
      AppLocalizations.of(context).t('draft.confirm_publish'),
    );
    if (!_active || !confirmed) return;
    await _run((scope, request) async {
      final draft = await _saveIfChanged(scope, request, input);
      if (!_active) return;
      _record(await scope.api.publish(draft, cancel: request));
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_scope != null) {
      ref.watch(authSessionProvider.select((state) => state.isAuthenticated));
      if (!_active) return const SizedBox.shrink();
    }
    final l10n = AppLocalizations.of(context);
    final enabled = widget.enabled && _request == null;
    final draft = _draft;
    final published = draft?.status == PostDraftStatus.published;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (draft != null) Text(draftStatusLabel(context, draft)),
        if (_message != null) Text(_message!),
        Wrap(
          spacing: 8,
          children: [
            if (!published) ...[
              TextButton.icon(
                key: const Key('cloud-draft-save'),
                onPressed: enabled ? _save : null,
                icon: const Icon(Icons.cloud_upload_outlined),
                label: Text(l10n.t('draft.save')),
              ),
              TextButton(
                key: const Key('cloud-draft-schedule'),
                onPressed: enabled ? _schedule : null,
                child: Text(l10n.t('draft.schedule')),
              ),
            ],
            if (draft?.status == PostDraftStatus.scheduled)
              TextButton(
                key: const Key('cloud-draft-unschedule'),
                onPressed: enabled
                    ? () => _run((scope, request) async {
                        _record(
                          await scope.api.unschedule(draft!, cancel: request),
                        );
                      })
                    : null,
                child: Text(l10n.t('draft.unschedule')),
              ),
            if (draft != null && !published)
              FilledButton(
                key: const Key('cloud-draft-publish'),
                onPressed: enabled ? _publish : null,
                child: Text(l10n.t('draft.publish')),
              ),
            if (draft != null && published)
              TextButton(
                onPressed: () => openPublishedDraft(context, draft),
                child: Text(l10n.t('draft.open_post')),
              ),
          ],
        ),
      ],
    );
  }
}
