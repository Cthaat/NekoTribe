// 帖子投票交互卡片组件：同时支持公共帖子与圈子帖子投票，负责选项单/多选提交、
// 动效票数与占比条渲染、前台可见视口定时轮询（5 秒周期）、账号/API 作用域切换隔离、
// 状态单调前进防回退，以及投票冲突（409）自动重拉与无权限/已删除自动隐藏。

import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../shared/motion/animated_count.dart';
import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/viewport_visibility.dart';
import '../domain/post_poll.dart';

/// 嵌入帖子卡片与详情页的投票交互组件。
///
/// 当 `groupId != null` 时调用 `groupsApiProvider` 对应接口，否则调用 `postsApiProvider`。
class PostPollCard extends ConsumerStatefulWidget {
  const PostPollCard({
    super.key,
    required this.postId,
    required this.poll,
    this.groupId,
    this.canWrite = true,
  });

  final int postId;
  /// 所属圈子 ID；为 `null` 时表示公共帖子投票。
  final int? groupId;
  final V2PostPoll poll;
  /// 外部权限控制（例如未加入私有圈子或只读模式下禁止投票）。
  final bool canWrite;

  @override
  ConsumerState<PostPollCard> createState() => _PostPollCardState();
}

class _PostPollCardState extends ConsumerState<PostPollCard>
    with WidgetsBindingObserver {
  /// 投票开启且处于当前可见视口时的定时拉取周期。
  static const _refreshInterval = Duration(seconds: 5);

  late V2PostPoll _poll = widget.poll;
  final _selection = <int>{};
  Timer? _timer;
  CancelToken? _request;
  bool _sending = false;
  bool _unavailable = false;
  bool _needsScopeRefresh = false;
  bool _trustEmbedded = true;
  bool _routeActive = false;
  late VoidCallback _stopSession;

  /// 当前用户是否满足投票前置条件：会话与数据有效、投票未关闭、尚未投过票、允许写入且已登录。
  bool get _canVote =>
      !_needsScopeRefresh &&
      !_unavailable &&
      !_poll.closed &&
      _poll.myOptionIds.isEmpty &&
      widget.canWrite &&
      ref.read(authSessionProvider).isAuthenticated;

  @override
  void initState() {
    super.initState();
    final tokens = ref.read(tokenStoreProvider);
    _needsScopeRefresh = tokens.isSessionChanging;
    _trustEmbedded = !_needsScopeRefresh;
    // 监听登录态、目标 API 实例及 TokenStore 替换：任何上下文变更都会使旧 `myOptionIds` 失效并等待重拉。
    _stopSession = tokens.listenSessionChanges(_scopeChanged);
    if (widget.groupId == null) {
      ref.listenManual(postsApiProvider, (_, _) => _scopeChanged());
    } else {
      ref.listenManual(groupsApiProvider, (_, _) => _scopeChanged());
    }
    ref.listenManual(tokenStoreProvider, (_, next) {
      _stopSession();
      _stopSession = next.listenSessionChanges(_scopeChanged);
      _scopeChanged();
    });
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // 仅当所在页面为顶层活跃路由且未暂停动画时才开启定时轮询。
    _routeActive =
        TickerMode.valuesOf(context).enabled &&
        (ModalRoute.isCurrentOf(context) ?? true);
    _syncTimer();
  }

  @override
  void didUpdateWidget(PostPollCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    assert(widget.postId == oldWidget.postId);
    assert(widget.groupId == oldWidget.groupId);
    assert(widget.poll.pollId == oldWidget.poll.pollId);
    // 若未发生过作用域切换，允许采用父级刷新的更新投票快照。
    if (_trustEmbedded &&
        !_unavailable &&
        !identical(widget.poll, oldWidget.poll)) {
      _apply(widget.poll);
    }
    if (!widget.canWrite) _selection.clear();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) => _syncTimer();

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _stopSession();
    _timer?.cancel();
    _request?.cancel();
    super.dispose();
  }

  /// 会话或 API 作用域变更时的状态重置：取消在途请求、停止信任父级旧快照并进入待刷新态。
  void _scopeChanged() {
    if (!mounted) return;
    _request?.cancel();
    _request = null;
    setState(() {
      _needsScopeRefresh = true;
      _trustEmbedded = false;
      _unavailable = false;
      _sending = false;
      _selection.clear();
    });
    _syncTimer();
  }

  /// 将不可用/无权限/已失效的投票卡片静默隐藏并停止轮询。
  void _hide() {
    _request = null;
    setState(() => _unavailable = true);
    _syncTimer();
  }

  /// 按卡片可见性、投票关闭状态、路由活跃度及 App 前后台生命周期启停 5 秒轮询定时器。
  void _syncTimer() {
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    if (_unavailable ||
        (!_needsScopeRefresh && _poll.closed) ||
        !_routeActive ||
        (lifecycle != null && lifecycle != AppLifecycleState.resumed)) {
      _timer?.cancel();
      _timer = null;
      return;
    }
    _timer ??= Timer.periodic(_refreshInterval, (_) {
      // 仅在卡片真正与当前可视视口相交时发包，避免列表屏外卡片消耗网络与电量。
      if (intersectsVisibleViewport(context)) unawaited(_refresh());
    });
  }

  /// 校验异步回调对应的请求令牌仍是当前活跃请求。
  bool _current(CancelToken request) =>
      mounted && !_unavailable && identical(_request, request);

  /// 合并新投票快照：同作用域下执行单调保护，拒绝总票数倒退、已关闭回退为未关闭或已投票状态丢失的陈旧数据。
  void _apply(V2PostPoll next) {
    if (next.pollId != _poll.pollId ||
        (!_needsScopeRefresh &&
            (next.totalBallots < _poll.totalBallots ||
                (_poll.closed && !next.closed) ||
                (_poll.myOptionIds.isNotEmpty && next.myOptionIds.isEmpty)))) {
      return;
    }
    _poll = next;
    _needsScopeRefresh = false;
    if (next.closed || next.myOptionIds.isNotEmpty) _selection.clear();
    _syncTimer();
  }

  /// 从服务端拉取最新投票统计；遇到 401/403/404 或 pollId 失配时自动隐藏卡片，其他瞬态网络错误静默保留现有数据。
  Future<void> _refresh() async {
    if (_request != null ||
        _unavailable ||
        (!_needsScopeRefresh && _poll.closed) ||
        ref.read(tokenStoreProvider).isSessionChanging) {
      return;
    }
    final request = _request = CancelToken();
    try {
      final groupId = widget.groupId;
      final next = groupId == null
          ? await ref
                .read(postsApiProvider)
                .getPoll(widget.postId, cancelToken: request)
          : await ref
                .read(groupsApiProvider)
                .getPoll(
                  groupId: groupId,
                  postId: widget.postId,
                  cancelToken: request,
                );
      if (!_current(request)) return;
      if (next.pollId != widget.poll.pollId) {
        _hide();
        return;
      }
      setState(() => _apply(next));
    } on ApiException catch (error) {
      if (_current(request) &&
          (error.isNotFound || error.isForbidden || error.isUnauthorized)) {
        _hide();
      }
    } catch (_) {
      // Keep the last confirmed result through transient refresh failures.
    } finally {
      if (_current(request)) _request = null;
    }
  }

  /// 提交用户投票：取消在途轮询请求，核对回执中 `myOptionIds` 与所选集合完全一致；
  /// 若服务端返回 409/40901 冲突（例如已在其他端投过票或投票刚截止），提示后立即触发一次刷新同步真态。
  Future<void> _vote() async {
    if (!_canVote || _sending || _selection.isEmpty) return;
    _request?.cancel();
    final request = _request = CancelToken();
    final selected = _selection.toList()..sort();
    setState(() => _sending = true);
    var refreshAfterConflict = false;
    try {
      final groupId = widget.groupId;
      final next = groupId == null
          ? await ref
                .read(postsApiProvider)
                .votePoll(widget.postId, selected, cancelToken: request)
          : await ref
                .read(groupsApiProvider)
                .votePoll(
                  groupId: groupId,
                  postId: widget.postId,
                  optionIds: selected,
                  cancelToken: request,
                );
      if (!_current(request)) return;
      // 校验回执中的已投选项集合与本次提交严格一致，防止脏回执误导用户。
      if (next.pollId != _poll.pollId ||
          next.myOptionIds.length != selected.length ||
          !next.myOptionIds.every(selected.contains)) {
        throw const FormatException('Invalid post poll receipt');
      }
      setState(() => _apply(next));
    } catch (error) {
      if (!_current(request)) return;
      if (error is ApiException && error.isNotFound) {
        _hide();
        return;
      }
      final conflict =
          error is ApiException &&
          (error.statusCode == 409 || error.code == 40901);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            conflict
                ? AppLocalizations.of(context).t('poll.vote_conflict')
                : ErrorView.describe(context, error),
          ),
        ),
      );
      refreshAfterConflict = conflict;
    } finally {
      if (_current(request)) {
        _request = null;
        setState(() => _sending = false);
        if (refreshAfterConflict) unawaited(_refresh());
      }
    }
  }

  /// 按单选/多选模式切换本地待提交选项集合。
  void _toggleOption(int id) {
    setState(() {
      if (_poll.multiple) {
        if (!_selection.remove(id)) _selection.add(id);
      } else {
        _selection
          ..clear()
          ..add(id);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    ref.watch(authSessionProvider.select((value) => value.isAuthenticated));
    if (_unavailable) return const SizedBox.shrink();
    final l10n = AppLocalizations.of(context);
    if (_needsScopeRefresh) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Text(l10n.t('poll.loading')),
      );
    }
    final materials = MaterialLocalizations.of(context);
    final deadline = _poll.closesAt.toLocal();
    final canVote = _canVote;
    final canSelect = canVote && !_sending;
    final percent = NumberFormat.decimalPercentPattern(
      locale: l10n.locale.languageCode,
      decimalDigits: 1,
    );
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 8),
      decoration: ShapeDecoration(
        color: SocialColors.of(context).surfaceSubtle,
        shape: RoundedSuperellipseBorder(
          borderRadius: BorderRadius.circular(AppRadius.tile),
        ),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
            child: Wrap(
              spacing: 10,
              children: [
                Text(
                  l10n.t(
                    _poll.multiple
                        ? 'poll.multiple_choice'
                        : 'poll.single_choice',
                  ),
                ),
                AnimatedCount(
                  count: _poll.totalBallots,
                  format: (count) => l10n
                      .t('poll.ballots')
                      .replaceFirst('{count}', '$count'),
                ),
                Text(
                  l10n
                      .t(_poll.closed ? 'poll.closed_at' : 'poll.closes_at')
                      .replaceFirst(
                        '{date}',
                        '${materials.formatShortDate(deadline)} '
                            '${TimeOfDay.fromDateTime(deadline).format(context)}',
                      ),
                ),
              ],
            ),
          ),
          for (final option in _poll.options)
            ListTile(
              key: ValueKey('post-poll-choice-${option.optionId}'),
              dense: true,
              leading: _poll.myOptionIds.contains(option.optionId)
                  ? Tooltip(
                      message: l10n.t('poll.your_choice'),
                      child: const Icon(Icons.check_circle),
                    )
                  : canVote
                  ? Icon(
                      _poll.multiple
                          ? _selection.contains(option.optionId)
                                ? Icons.check_box
                                : Icons.check_box_outline_blank
                          : _selection.contains(option.optionId)
                          ? Icons.radio_button_checked
                          : Icons.radio_button_unchecked,
                    )
                  : null,
              selected:
                  _selection.contains(option.optionId) ||
                  _poll.myOptionIds.contains(option.optionId),
              onTap: canSelect ? () => _toggleOption(option.optionId) : null,
              title: Text(option.text),
              subtitle: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(l10n.t('poll.option_results')
                      .replaceFirst('{count}', '${option.votesCount}')
                      .replaceFirst('{percent}', percent.format(option.percent / 100))),
                  TweenAnimationBuilder<double>(
                    tween: Tween(end: option.percent / 100),
                    duration: AppMotion.resolve(context, AppMotion.base),
                    curve: AppMotion.standardCurve,
                    builder: (_, value, _) => LinearProgressIndicator(
                      value: value.clamp(0, 1),
                      borderRadius: BorderRadius.circular(3),
                    ),
                  ),
                ],
              ),
            ),
          if (canVote)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
              child: FilledButton.tonal(
                key: const Key('post-poll-vote'),
                onPressed: canSelect && _selection.isNotEmpty ? _vote : null,
                child: Text(l10n.t('poll.vote')),
              ),
            ),
        ],
      ),
    );
  }
}
