// GitHub OAuth 轮询授权弹窗与错误映射工具，复用于“GitHub 快捷登录”与“账号绑定 GitHub”两类流程。
// 核心工作流：弹窗初始化即向后端创建 OAuth 流程并启动 5 分钟超时计时 -> 用户手动点击在外部浏览器打开授权页
// （满足 Web 浏览器用户手势弹窗策略）-> 首次外链成功后每 2 秒轮询完成态 -> 监听会话变更自动取消并关闭过期弹窗。

import 'dart:async';

import 'package:dio/dio.dart' show CancelToken;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../data/auth_repository.dart';
import '../domain/github_oauth_models.dart';

/// 外部浏览器拉起回调 Provider，默认使用 `url_launcher` 外跳应用或 Web 新标签页，便于单测注入桩实现。
final gitHubAuthorizationLauncherProvider =
    Provider<Future<bool> Function(Uri)>(
      (ref) =>
          (url) => launchUrl(
            url,
            mode: LaunchMode.externalApplication,
            webOnlyWindowName: '_blank',
          ),
    );

/// 将 GitHub OAuth 创建/轮询接口的 HTTP 状态码映射为对应的本地化用户错误提示。
String gitHubOAuthError(BuildContext context, Object error) {
  final status = error is ApiException ? error.statusCode : null;
  return AppLocalizations.of(context).t(switch (status) {
    401 => 'github_oauth.authorization_failed',
    403 => 'error.forbidden',
    404 => 'error.not_found',
    409 => 'github_oauth.conflict',
    503 => 'github_oauth.unavailable',
    _ => 'error.generic',
  });
}

/// 展示不可点击遮罩关闭的 GitHub OAuth 授权进度弹窗，成功时返回轮询回执 `T`，取消或失效时返回 null。
Future<T?> showGitHubOAuth<T>({
  required BuildContext context,
  required AuthRepository repository,
  required bool Function() isCurrent,
  required bool signIn,
  required Future<T?> Function(GitHubOAuthFlow, CancelToken) poll,
}) => showDialog<T>(
  context: context,
  barrierDismissible: false,
  builder: (_) => _GitHubOAuthDialog<T>(
    repository: repository,
    isCurrent: isCurrent,
    signIn: signIn,
    poll: poll,
  ),
);

/// GitHub OAuth 轮询授权内部对话框组件，持有对应模式（登录/绑定）及外部作用域守卫。
class _GitHubOAuthDialog<T> extends ConsumerStatefulWidget {
  const _GitHubOAuthDialog({
    required this.repository,
    required this.isCurrent,
    required this.signIn,
    required this.poll,
  });

  final AuthRepository repository;
  final bool Function() isCurrent;
  final bool signIn;
  final Future<T?> Function(GitHubOAuthFlow, CancelToken) poll;

  @override
  ConsumerState<_GitHubOAuthDialog<T>> createState() =>
      _GitHubOAuthDialogState<T>();
}

class _GitHubOAuthDialogState<T> extends ConsumerState<_GitHubOAuthDialog<T>> {
  final _cancelToken = CancelToken();
  late final VoidCallback _stopObserving;
  Timer? _expiry;
  Timer? _nextPoll;
  GitHubOAuthFlow? _flow;
  String? _error;
  bool _launching = false;
  bool _waiting = false;
  bool _closed = false;

  /// 综合判定当前弹窗流程是否仍有效：组件存活、未取消网络令牌且外部会话/端点作用域未变更。
  bool get _active =>
      mounted && !_cancelToken.isCancelled && widget.isCurrent();

  @override
  void initState() {
    super.initState();
    // 订阅认证仓库会话版本变更，一旦发生并发登录/登出立即终止本次 OAuth 轮询
    _stopObserving = widget.repository.listenSessionChanges(_scopeChanged);
    unawaited(_begin());
  }

  /// 向后端发起 OAuth 流程创建，并在请求前预先启动与后端对齐的本地 5 分钟超时计时器。
  Future<void> _begin() async {
    if (!_active) return;
    // 在请求发出前启动本地超时计时，以覆盖网络往返延迟
    // Start the local deadline before the request to account for its latency.
    _expiry = Timer(GitHubOAuthFlow.duration, () {
      if (_active) {
        _fail(AppLocalizations.of(context).t('github_oauth.expired'));
      }
    });
    try {
      final flow = await widget.repository.beginGitHubOAuth(
        signIn: widget.signIn,
        cancelToken: _cancelToken,
      );
      if (_active) setState(() => _flow = flow);
    } catch (error) {
      if (_active) _fail(gitHubOAuthError(context, error));
    }
  }

  /// 当外部会话版本或认证仓库实例发生变更导致作用域失效时，立刻中止请求并在当前帧末安全关闭弹窗。
  void _scopeChanged() {
    if (!mounted || _closed || _cancelToken.isCancelled || widget.isCurrent()) {
      return;
    }
    _stop();
    // 延迟至帧末关闭路由，避免在 Riverpod 通知或 build 期间直接操作 Navigator 触发重入异常
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && !_closed) _close();
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  /// 由用户点击触发外部浏览器打开 GitHub 授权链接；首次拉起成功后启动后台 2 秒周期轮询。
  Future<void> _open() async {
    final flow = _flow;
    if (!_active || _launching || flow == null) return;
    setState(() {
      _launching = true;
      _error = null;
    });
    var opened = false;
    try {
      // 直接在按钮点击回调栈内拉起外部链接，避免 Web 浏览器拦截非用户手势触发的新窗口
      // This is reached directly from the button tap, including on Web.
      opened = await ref.read(gitHubAuthorizationLauncherProvider)(
        flow.authorizationUrl,
      );
    } catch (_) {
      // 拉起失败时不清空 _flow，允许用户排查后再次点击重试
      // A failed launcher leaves the current flow available for another tap.
    }
    if (!_active) return;
    final wasWaiting = _waiting;
    setState(() {
      _launching = false;
      _waiting = _waiting || opened;
      if (!opened) {
        _error = AppLocalizations.of(context).t('github_oauth.open_failed');
      }
    });
    // 仅在首次成功打开授权页时启动轮询链，重复点击“重新打开”不会派生多条并发轮询
    if (opened && !wasWaiting) unawaited(_poll(flow));
  }

  /// 每隔 2 秒轮询一次后端完成端点；拿到非空回执后关闭弹窗返回结果，失败则终止流程并展示错误。
  Future<void> _poll(GitHubOAuthFlow flow) async {
    if (!_active) return;
    try {
      final receipt = await widget.poll(flow, _cancelToken);
      if (!_active) return;
      if (receipt != null) {
        _close(receipt);
        return;
      }
      _nextPoll = Timer(const Duration(seconds: 2), () => _poll(flow));
    } catch (error) {
      if (_active) _fail(gitHubOAuthError(context, error));
    }
  }

  /// 清理所有定时器、取消飞行中的 Dio 请求并清空当前流程引用。
  void _stop() {
    _expiry?.cancel();
    _nextPoll?.cancel();
    if (!_cancelToken.isCancelled) _cancelToken.cancel();
    _flow = null;
  }

  /// 终止流程并将错误提示展示在对话框内容区。
  void _fail(String description) {
    _stop();
    setState(() => _error = description);
  }

  /// 幂等关闭当前弹窗路由：若位于导航栈顶则 pop，若已被上方其他路由覆盖则使用 removeRoute 安全移除。
  void _close([T? result]) {
    if (_closed) return;
    _closed = true;
    _stop();
    final route = ModalRoute.of<T>(context);
    final navigator = route?.navigator;
    if (route?.isCurrent == true) {
      navigator?.pop(result);
    } else if (route?.isActive == true) {
      navigator?.removeRoute(route!, result);
    }
  }

  @override
  void dispose() {
    _closed = true;
    _stopObserving();
    _stop();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // 监听认证仓库 Provider 重建（例如切换 API 端点），同步触发作用域失效回收
    ref.listen(authRepositoryProvider, (_, _) => _scopeChanged());
    final l10n = AppLocalizations.of(context);
    final flow = _flow;
    final dialog = AlertDialog(
      title: Text(
        l10n.t(widget.signIn ? 'github_oauth.sign_in' : 'github_oauth.link'),
      ),
      content: _error != null
          ? Text(_error!)
          : flow == null
          ? const LinearProgressIndicator()
          : Text(
              l10n.t(
                _waiting ? 'github_oauth.waiting' : 'github_oauth.open_hint',
              ),
            ),
      actions: [
        TextButton(onPressed: _close, child: Text(l10n.t('common.cancel'))),
        if (flow != null)
          FilledButton(
            onPressed: _launching ? null : _open,
            child: Text(l10n.t('github_oauth.open')),
          ),
      ],
    );
    // 捕获系统返回键关闭弹窗的场景，确保同步释放定时器与网络请求
    return PopScope<T>(
      onPopInvokedWithResult: (popped, _) {
        if (popped) {
          _closed = true;
          _stop();
        }
      },
      child: dialog,
    );
  }
}
