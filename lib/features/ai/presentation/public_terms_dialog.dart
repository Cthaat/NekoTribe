// 公开条款与审核规则详情对话框。
// 以可滚动弹窗形式异步渲染由外部传入的文档 Future，用于 `ModerationAdviceDialog` 中查阅引用的社区规范条款。

import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';

/// 异步展示标题与分段正文的公开条款/审核规则弹窗。
class PublicTermsDialog extends StatelessWidget {
  const PublicTermsDialog({
    super.key,
    required this.title,
    required this.document,
  });

  /// 弹窗顶部显示的条款或规则标识标题。
  final String title;

  /// 异步加载的条款正文记录；解析为 null 表示对应规则版本不可用。
  final Future<({String title, List<String> blocks})?> document;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      scrollable: true,
      title: Text(title),
      content: FutureBuilder(
        future: document,
        builder: (context, snapshot) {
          // 尚未完成读取时先展示轻量加载占位文案。
          if (snapshot.connectionState != ConnectionState.done) {
            return Text(l10n.t('moderation.advice.loadingRule'));
          }
          // 文档不存在或读取降级为空时向用户提示规则不可用。
          final data = snapshot.data;
          if (data == null) {
            return Text(l10n.t('moderation.advice.ruleUnavailable'));
          }
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(data.title, style: Theme.of(context).textTheme.titleMedium),
              for (final block in data.blocks)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text(block),
                ),
            ],
          );
        },
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.close')),
        ),
      ],
    );
  }
}
