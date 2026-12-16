// 服务条款只读展示页面，提供分章节的本地化协议文本并适配宽窄屏阅读宽度。
// 顶部导航栏返回按钮兼容普通入栈返回与独立深链进入（栈空时兜底跳转至 `/feed`）。

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/widgets/responsive.dart';

/// 服务条款页面，按章节渲染协议接受、账号规范、社区行为、终止条款与联系信息。
class TermsScreen extends StatelessWidget {
  /// 构造服务条款页面。
  const TermsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text(l10n.t('terms.title')),
        // 若页面由外部链接直接打开且无可回退路由栈，回退到主信息流防止死路
        leading: IconButton(
          tooltip: MaterialLocalizations.of(context).backButtonTooltip,
          icon: const Icon(Icons.arrow_back),
          onPressed: () =>
              context.canPop() ? context.pop() : context.go('/feed'),
        ),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView(
            padding: const EdgeInsets.all(20),
            children: [
              Row(
                children: [
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: theme.colorScheme.primary.withValues(alpha: 0.12),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Icon(
                      Icons.article_outlined,
                      color: theme.colorScheme.primary,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          l10n.t('terms.heading'),
                          style: theme.textTheme.titleLarge?.copyWith(
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          l10n.t('terms.updated'),
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 24),
              _Section(
                title: l10n.t('terms.acceptance.title'),
                body: l10n.t('terms.acceptance.body'),
              ),
              _Section(
                title: l10n.t('terms.accounts.title'),
                body: l10n.t('terms.accounts.body'),
              ),
              _Section(
                title: l10n.t('terms.conduct.title'),
                body: l10n.t('terms.conduct.body'),
              ),
              _Section(
                title: l10n.t('terms.termination.title'),
                body: l10n.t('terms.termination.body'),
              ),
              _Section(
                title: l10n.t('terms.questions.title'),
                body: l10n.t('terms.questions.body'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 条款单章节排版组件，统一渲染加粗标题与 1.5 倍行距正文。
class _Section extends StatelessWidget {
  const _Section({required this.title, required this.body});

  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            title,
            style: theme.textTheme.titleMedium?.copyWith(
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 8),
          Text(
            body,
            style: theme.textTheme.bodyMedium?.copyWith(height: 1.5),
          ),
        ],
      ),
    );
  }
}
