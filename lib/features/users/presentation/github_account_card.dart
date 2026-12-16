// 安全设置页中的 GitHub 账号关联管理卡片。
// 展开折叠项时按需查询当前账号的 GitHub OAuth 绑定状态，支持通过 `showGitHubOAuth` 轮询绑定
// 以及二次确认解绑，全程借助父级注入的 `isCurrent` 守卫防止跨会话脏状态写回。

import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../auth/data/auth_repository.dart';
import '../../auth/domain/github_oauth_models.dart';
import '../../auth/presentation/github_oauth_dialog.dart';

/// GitHub 第三方账号绑定与解绑折叠卡片。
class GitHubAccountCard extends StatefulWidget {
  const GitHubAccountCard({
    super.key,
    required this.repository,
    required this.isCurrent,
  });

  /// 父页面锁定的认证仓库实例。
  final AuthRepository repository;

  /// 父页面提供的会话有效性守卫，返回 `false` 时放弃所有异步回写。
  final bool Function() isCurrent;

  @override
  State<GitHubAccountCard> createState() => _GitHubAccountCardState();
}

/// `GitHubAccountCard` 状态类，维护懒加载状态、操作互斥锁及错误反馈。
class _GitHubAccountCardState extends State<GitHubAccountCard> {
  GitHubLink? _link;
  bool _loaded = false;
  bool _busy = false;
  String? _error;

  /// 组合组件挂载状态与父级会话归属校验。
  bool _isCurrent() => mounted && widget.isCurrent();

  /// 串行执行异步操作，统一维护 `_busy` 锁并把异常映射为本地化 GitHub OAuth 错误文本。
  Future<void> _run(Future<void> Function() action) async {
    if (_busy || !_isCurrent()) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await action();
    } catch (error) {
      if (_isCurrent()) {
        setState(() => _error = gitHubOAuthError(context, error));
      }
    } finally {
      if (_isCurrent()) setState(() => _busy = false);
    }
  }

  /// 在会话仍有效时写回最新绑定信息并标记已完成加载。
  void _apply(GitHubLink? link) {
    if (!_isCurrent()) return;
    setState(() {
      _loaded = true;
      _link = link;
    });
  }

  /// 查询当前账号的 GitHub 绑定信息。
  Future<void> _readLink() => _run(() async {
    _apply(await widget.repository.readGitHubLink());
  });

  /// 发起绑定模式（`signIn: false`）的 GitHub OAuth 弹窗轮询流程，成功后刷新绑定展示。
  Future<void> _linkAccount() => _run(() async {
    final result = await showGitHubOAuth<GitHubLink>(
      context: context,
      repository: widget.repository,
      isCurrent: _isCurrent,
      signIn: false,
      poll: (flow, cancel) =>
          widget.repository.pollGitHubLink(flow, cancelToken: cancel),
    );
    if (result != null) _apply(result);
  });

  /// 弹出二次确认框并在确认后解除 GitHub 绑定。
  Future<void> _unlinkAccount() async {
    if (_busy || !_isCurrent()) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(l10n.t('github_oauth.unlink')),
        content: Text(l10n.t('github_oauth.unlink_confirm')),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(l10n.t('github_oauth.unlink')),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    await _run(() async {
      await widget.repository.removeGitHubLink();
      _apply(null);
    });
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final link = _link;
    return Card(
      child: ExpansionTile(
        leading: const Icon(Icons.link_outlined),
        title: Text(l10n.t('github_oauth.title')),
        onExpansionChanged: (open) {
          // 展开卡片时再触发绑定状态查询，避免未展开时产生额外请求。
          if (open) _readLink();
        },
        expandedCrossAxisAlignment: CrossAxisAlignment.start,
        childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
        children: [
          if (_busy && !_loaded) const LinearProgressIndicator(),
          if (_error != null)
            Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          if (!_loaded && _error != null)
            TextButton(
              onPressed: _busy ? null : _readLink,
              child: Text(l10n.t('common.retry')),
            ),
          if (_loaded && link == null) ...[
            Text(l10n.t('github_oauth.unlinked')),
            OutlinedButton(
              onPressed: _busy ? null : _linkAccount,
              child: Text(l10n.t('github_oauth.link')),
            ),
          ],
          if (_loaded && link != null) ...[
            Text('@${link.login}'),
            OutlinedButton(
              onPressed: _busy ? null : _unlinkAccount,
              child: Text(l10n.t('github_oauth.unlink')),
            ),
          ],
        ],
      ),
    );
  }
}
