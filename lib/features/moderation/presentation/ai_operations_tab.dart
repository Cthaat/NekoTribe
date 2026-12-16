// 审核工作台「AI 运营」标签页：展示 AI 推理后端、配置修订版、各用途模型运行状态、
// 全局配额使用情况、检索索引规模/阶段及人工审核反馈计数。
// 通过 Riverpod 私有 `_overview` Provider 拉取 `ModerationApi.aiOperations`，
// 并在会话切换或登出时主动失效缓存，确保不残留上一个账号的监控数据。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/status_views.dart';
import '../domain/ai_operations_summary.dart';

/// 自动释放的 AI 运营状态异步提供者。
///
/// 同时订阅认证态与底层令牌存储的会话变更通知，未登录时直接返回 `null` 短路请求。
final _overview = FutureProvider.autoDispose<AiOpsSummary?>((ref) {
  final session = ref.watch(authSessionProvider);
  final api = ref.watch(moderationApiProvider);
  // 监听会话/Token 变更并在销毁时解除订阅，防止账号切换后沿用旧运营快照或泄漏监听。
  final stop = ref
      .watch(tokenStoreProvider)
      .listenSessionChanges(ref.invalidateSelf);
  ref.onDispose(stop);
  return session.isAuthenticated ? api.aiOperations() : null;
});

/// 审核中心第 7 个标签页，负责渲染 AI 运营监控面板并支持下拉与按钮刷新。
class AiOperationsTab extends ConsumerWidget {
  const AiOperationsTab({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final result = ref.watch(_overview);
    final l10n = AppLocalizations.of(context);
    String label(String key) => l10n.t('moderation.aiOps.$key');
    void reload() => ref.invalidate(_overview);
    return result.when(
      // 显式在手动刷新/重载期间切换回加载态，避免管理员误以为刷新未触发。
      skipLoadingOnRefresh: false,
      skipLoadingOnReload: false,
      loading: () => const Center(child: CircularProgressIndicator()),
      error: (error, _) => ErrorView(error: error, onRetry: reload),
      data: (summary) {
        // 未认证会话被上游短路返回 null 时直接折叠视图。
        if (summary == null) return const SizedBox.shrink();
        // 配额已用或上限缺失时统一降级为「不可用」提示，避免展示残缺比例。
        final quota = summary.quotaUsed == null || summary.quotaLimit == null
            ? label('unavailable')
            : '${summary.quotaUsed} / ${summary.quotaLimit} · ${summary.windowSeconds} s';
        return RefreshIndicator(
          onRefresh: () async => ref.refresh(_overview.future),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              // 顶部概览条：展示当前推理后端、配置版本号及手动刷新入口。
              ListTile(
                leading: const Icon(Icons.monitor_heart_outlined),
                title: Text('${label('backend')} ${summary.backend}'),
                subtitle: Text(
                  '${label('revision')} ${summary.revision ?? label('unavailable')}',
                ),
                trailing: IconButton(
                  onPressed: reload,
                  tooltip: l10n.t('common.refresh'),
                  icon: const Icon(Icons.refresh),
                ),
              ),
              // 模型通道状态卡片：按用途列出所绑定的模型/版本及健康态。
              Card(
                child: Column(
                  children: [
                    for (final model in summary.models)
                      ListTile(
                        title: Text(label(model.purpose)),
                        subtitle: model.model == null
                            ? null
                            : Text(
                                [
                                  model.model!,
                                  if (model.version != null) model.version!,
                                ].join(' · '),
                              ),
                        trailing: Text(label(model.state)),
                      ),
                  ],
                ),
              ),
              // 运行遥测卡片：聚合展示配额窗口、检索索引状态与人工反馈分布。
              Card(
                child: Column(
                  children: [
                    ListTile(
                      title: Text(label('quota')),
                      subtitle: Text(quota),
                    ),
                    ListTile(
                      title: Text(label('index')),
                      subtitle: Text(
                        summary.indexPoints == null
                            ? label('unavailable')
                            : '${label('points')} ${summary.indexPoints} · ${label(summary.indexPhase ?? 'unavailable')}',
                      ),
                    ),
                    ListTile(
                      title: Text(label('feedback')),
                      subtitle: Text(
                        '${label('helpful')} ${summary.helpful} · ${label('incorrect')} ${summary.incorrect} · ${label('insufficient')} ${summary.insufficient}',
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
