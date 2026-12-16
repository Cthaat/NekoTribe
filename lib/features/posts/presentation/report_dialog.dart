// 通用违规内容举报弹窗：以 Liquid Glass 对话框收集举报分类（默认 `spam`）与可选说明，
// 提交至 `PostsApi.reportContent`，并在关闭后根据提交结果提示用户并释放控制器资源。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/status_views.dart';

/// 弹出举报对话框并提交对 `targetType`（如 `post`/`comment`/`user`）与 `targetId` 的违规举报。
///
/// 提交失败时在弹窗上下文展示错误提示并保持对话框开启，便于用户重试或调整说明；
/// 提交成功关闭弹窗后，在外部 `context` 弹出液态玻璃风格成功通知。
Future<void> showReportDialog(
  BuildContext context,
  WidgetRef ref, {
  required String targetType,
  required int targetId,
}) async {
  final reasonController = TextEditingController();
  final descController = TextEditingController();
  String? selectedReason = 'spam';
  final l10n = AppLocalizations.of(context);
  final saved = await showLiquidGlassDialog<bool>(
    context: context,
    builder: (ctx) {
      return StatefulBuilder(
        builder: (ctx, setLocal) {
          return LiquidGlassAlertContent(
            title: Text(l10n.t('common.report')),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  DropdownButtonFormField<String>(
                    initialValue: selectedReason,
                    items: [
                      DropdownMenuItem(
                        value: 'spam',
                        child: Text(l10n.t('report.reason.spam')),
                      ),
                      DropdownMenuItem(
                        value: 'abuse',
                        child: Text(l10n.t('report.reason.abuse')),
                      ),
                      DropdownMenuItem(
                        value: 'hate',
                        child: Text(l10n.t('report.reason.hate')),
                      ),
                      DropdownMenuItem(
                        value: 'sexual',
                        child: Text(l10n.t('report.reason.sexual')),
                      ),
                      DropdownMenuItem(
                        value: 'violence',
                        child: Text(l10n.t('report.reason.violence')),
                      ),
                      DropdownMenuItem(
                        value: 'misinformation',
                        child: Text(l10n.t('report.reason.misinformation')),
                      ),
                      DropdownMenuItem(
                        value: 'other',
                        child: Text(l10n.t('report.reason.other')),
                      ),
                    ],
                    onChanged: (v) => setLocal(() => selectedReason = v),
                    decoration: InputDecoration(
                      labelText: l10n.t('common.reason'),
                    ),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: descController,
                    maxLines: 3,
                    decoration: InputDecoration(
                      labelText: l10n.t('report.details'),
                      border: const OutlineInputBorder(),
                    ),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(false),
                child: Text(l10n.t('common.cancel')),
              ),
              FilledButton(
                onPressed: () async {
                  try {
                    await ref
                        .read(postsApiProvider)
                        .reportContent(
                          targetType: targetType,
                          targetId: targetId,
                          reason: selectedReason ?? 'other',
                          // 纯空白补充说明按未填写处理，避免提交无意义空白字符。
                          description: descController.text.trim().isEmpty
                              ? null
                              : descController.text.trim(),
                        );
                    if (ctx.mounted) Navigator.of(ctx).pop(true);
                  } catch (e) {
                    if (!ctx.mounted) return;
                    ScaffoldMessenger.of(ctx).showSnackBar(
                      SnackBar(content: Text(ErrorView.describe(ctx, e))),
                    );
                  }
                },
                child: Text(l10n.t('common.confirm')),
              ),
            ],
          );
        },
      );
    },
  );
  if (saved == true && context.mounted) {
    ScaffoldMessenger.of(context).showSnackBar(liquidGlassSnackBar(context, l10n.t('report.submitted')));
  }
  reasonController.dispose();
  descController.dispose();
}
