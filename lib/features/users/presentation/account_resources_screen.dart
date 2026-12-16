// 账号资源与配额管理页，复用于 Pro（AI 配额优先）与 Billing（资源用量与导出）两个入口。
// 通过 `_usageProvider` 拉取当前登录账号的配额、媒体存储及对话统计，并借助条件导入的
// `saveAttachment` 实现跨平台（Native / Web）的 JSON 与 Markdown 账号数据导出。

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/motion/skeleton.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../media/presentation/save_attachment_native.dart'
    if (dart.library.js_interop) '../../media/presentation/save_attachment_web.dart';
import '../domain/account_usage.dart';

/// 查询当前已登录账号的资源用量；未认证时直接返回 `null` 避免无权限请求。
final _usageProvider = FutureProvider.autoDispose<AccountUsage?>((ref) {
  final session = ref.watch(authSessionProvider);
  final repository = ref.watch(usersRepositoryProvider);
  return session.isAuthenticated ? repository.accountUsage() : null;
});

/// 账号资源用量与数据导出页面。
///
/// `quotaFirst` 为 `true` 时使用 AI 配额标题，便于 `ProScreen` 与 `BillingScreen` 共用同一实现。
class AccountResourcesScreen extends ConsumerStatefulWidget {
  const AccountResourcesScreen({super.key, this.quotaFirst = false});

  /// 是否以 AI 配额视角展示页面标题。
  final bool quotaFirst;

  @override
  ConsumerState<AccountResourcesScreen> createState() =>
      _AccountResourcesScreenState();
}

/// `AccountResourcesScreen` 状态类，负责管理导出请求取消令牌与会话变更同步。
class _AccountResourcesScreenState
    extends ConsumerState<AccountResourcesScreen> {
  // 当前进行中的导出取消令牌，非空同时作为防并发点击锁。
  CancelToken? _download;
  late final VoidCallback _stopSessionListener;

  @override
  void initState() {
    super.initState();
    // 会话切换时立刻中止在途导出并失效用量缓存，防止展示或保存上一个账号的数据。
    _stopSessionListener = ref.read(tokenStoreProvider).listenSessionChanges(
      () {
        _download?.cancel();
        ref.invalidate(_usageProvider);
      },
    );
  }

  @override
  void dispose() {
    _stopSessionListener();
    _download?.cancel();
    super.dispose();
  }

  /// 按指定格式导出账号归档并调用跨平台保存器落盘或触发浏览器下载。
  Future<void> _save(AccountExportFormat format) async {
    if (_download != null) return;
    final repository = ref.read(usersRepositoryProvider);
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    final cancel = CancelToken();
    setState(() => _download = cancel);
    // 校验当前页面仍挂载、导出未被取消且底层用户仓库未因会话切换而替换。
    bool isCurrent() =>
        mounted &&
        !cancel.isCancelled &&
        identical(ref.read(usersRepositoryProvider), repository);
    try {
      await saveAttachment(
        'nekotribe-account.${format.extension}',
        readBytes: () => repository.exportAccount(format, cancelToken: cancel),
        readParts: () async* {
          yield await repository.exportAccount(format, cancelToken: cancel);
        },
        isCurrent: isCurrent,
      );
    } catch (_) {
      // 仅在仍属当前有效会话且非主动取消时提示失败。
      if (isCurrent()) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.t('account.resources.export_failed'))),
        );
      }
    } finally {
      if (mounted) setState(() => _download = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final usage = ref.watch(_usageProvider);
    final authenticated = ref.watch(authSessionProvider).isAuthenticated;
    final title = l10n.t(
      widget.quotaFirst
          ? 'account.resources.ai_title'
          : 'account.resources.title',
    );
    return Scaffold(
      appBar: AppBar(title: Text(title)),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              SkeletonCrossFade(loading: usage.isLoading, child: usage.when(
                skipLoadingOnRefresh: false,
                skipLoadingOnReload: false,
                loading: () => const ListTileSkeleton(),
                error: (error, _) => ErrorView(
                  error: error,
                  onRetry: () => ref.invalidate(_usageProvider),
                ),
                data: (data) =>
                    data == null ? const SizedBox.shrink() : _UsageCard(data),
              )),
              if (authenticated) ...[
                const SizedBox(height: 16),
                Text(
                  l10n.t('account.resources.export'),
                  style: Theme.of(context).textTheme.titleMedium,
                ),
                Text(l10n.t('account.resources.export_description')),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  children: [
                    for (final format in AccountExportFormat.values)
                      OutlinedButton.icon(
                        onPressed: _download == null
                            ? () => _save(format)
                            : null,
                        icon: const Icon(Icons.download_outlined),
                        label: Text(
                          format == AccountExportFormat.json
                              ? 'JSON'
                              : 'Markdown',
                        ),
                      ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// 展示账号 AI 配额窗口、媒体占用与历史会话计数的摘要卡片。
class _UsageCard extends StatelessWidget {
  const _UsageCard(this.usage);

  /// 服务端返回的账号资源用量快照。
  final AccountUsage usage;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    // 配额字段任一缺失时降级展示「不可用」文案，避免拼出 null 占位符。
    final quota = usage.usedUnits == null || usage.limitUnits == null
        ? l10n.t('account.resources.unavailable')
        : l10n
              .t('account.resources.quota_value')
              .replaceAll('{used}', '${usage.usedUnits}')
              .replaceAll('{limit}', '${usage.limitUnits}')
              .replaceAll('{seconds}', '${usage.windowSeconds}');
    final media = l10n
        .t('account.resources.media_value')
        .replaceAll('{files}', '${usage.mediaFiles}')
        .replaceAll('{bytes}', '${usage.mediaBytes}');
    return Card(
      child: Column(
        children: [
          ListTile(
            leading: const Icon(Icons.speed),
            title: Text(l10n.t('account.resources.quota')),
            subtitle: Text(quota),
          ),
          ListTile(
            leading: const Icon(Icons.storage_outlined),
            title: Text(l10n.t('account.resources.media')),
            subtitle: Text(media),
          ),
          ListTile(
            leading: const Icon(Icons.chat_bubble_outline),
            title: Text(l10n.t('account.resources.history')),
            subtitle: Text('${usage.conversations}'),
          ),
        ],
      ),
    );
  }
}
