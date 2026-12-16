// 帖子/文本内嵌情感分析预测弹窗。
// 弹窗打开后按“账号功能开关 -> 服务端集成状态 -> 文本非空校验 -> 模型预测”链路执行，
// 依据当前请求态切换展示加载态、账号未启用引导、可重试错误提示或情感标签与概率分布。
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/status_views.dart';
import '../data/sentiment_flow_api.dart';

/// 弹出针对指定文本的情感分析结果对话框，供帖子卡片等业务入口直接调用。
Future<void> showSentimentPredictionDialog({
  required BuildContext context,
  required String text,
  int? postId,
}) {
  return showDialog<void>(
    context: context,
    builder: (_) => SentimentPredictionDialog(text: text, postId: postId),
  );
}

/// 承载单条文本情感预测流程及多状态结果展示的对话框组件。
class SentimentPredictionDialog extends ConsumerStatefulWidget {
  const SentimentPredictionDialog({super.key, required this.text, this.postId});

  /// 待分析的原始文本内容。
  final String text;

  /// 关联帖子 ID（可选上下文标识）。
  final int? postId;

  @override
  ConsumerState<SentimentPredictionDialog> createState() =>
      _SentimentPredictionDialogState();
}

class _SentimentPredictionDialogState
    extends ConsumerState<SentimentPredictionDialog> {
  /// 最近一次成功的预测结果。
  V2SentimentPrediction? _prediction;

  /// 预测链路中捕获到的异常对象。
  Object? _error;

  /// 是否正在执行校验或网络预测请求。
  bool _loading = true;

  /// 当前账号是否在个人设置中关闭了 AI 情感分析功能。
  bool _accountDisabled = false;

  @override
  void initState() {
    super.initState();
    // 延后到微任务中触发预测，确保首帧挂载后可安全读取 InheritedWidget（如本地化对象）。
    Future.microtask(_runPrediction);
  }

  /// 执行完整的情感预测流水线并刷新弹窗状态。
  /// 顺序检查账号开关、服务端集成可用性与输入文本非空，所有异步回调均做 `mounted` 守卫。
  Future<void> _runPrediction() async {
    setState(() {
      _loading = true;
      _error = null;
      _prediction = null;
      _accountDisabled = false;
    });

    try {
      final l10n = AppLocalizations.of(context);
      // 先校验当前账号是否已在偏好设置中开启情感分析功能。
      final settings = await ref.read(usersRepositoryProvider).getSettings();
      if (settings.aiSentimentEnabled != true) {
        if (!mounted) return;
        setState(() {
          _accountDisabled = true;
          _loading = false;
        });
        return;
      }

      // 再核查后端 SentimentFlow 集成开关与上游地址是否已配置就绪。
      final config = await ref.read(sentimentFlowApiProvider).config();
      if (!config.enabled || !config.baseUrlConfigured) {
        throw Exception(l10n.t('sentiment.prediction.integrationDisabled'));
      }

      final text = widget.text.trim();
      if (text.isEmpty) {
        throw Exception(l10n.t('sentiment.prediction.emptyText'));
      }

      // 携带用户账号预设的模型及返回选项发起代理预测。
      final prediction = await ref
          .read(sentimentFlowApiProvider)
          .predict(
            text: text,
            modelId: settings.aiSentimentModelId,
            returnProbabilities: settings.aiSentimentReturnProbabilities,
            includeMetadata: settings.aiSentimentIncludeMetadata,
            topK: settings.aiSentimentTopK,
          );
      if (!mounted) return;
      setState(() {
        _prediction = prediction;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return AlertDialog(
      titlePadding: const EdgeInsets.fromLTRB(24, 20, 24, 0),
      contentPadding: const EdgeInsets.fromLTRB(24, 16, 24, 0),
      actionsPadding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
      title: Row(
        children: [
          Icon(Icons.psychology_alt_outlined, color: theme.colorScheme.primary),
          const SizedBox(width: 8),
          Expanded(child: Text(l10n.t('sentiment.prediction.title'))),
        ],
      ),
      content: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 520),
        // 按“加载中 -> 账号未开启 -> 异常 -> 预测结果”的优先级互斥渲染主体内容。
        child: _loading
            ? _LoadingBody(message: l10n.t('sentiment.prediction.loading'))
            : _accountDisabled
            ? _InfoBody(
                icon: Icons.settings_outlined,
                title: l10n.t('sentiment.prediction.disabledTitle'),
                message: l10n.t('sentiment.prediction.disabledDescription'),
              )
            : _error != null
            ? _ErrorBody(error: _error!, onRetry: _runPrediction)
            : _prediction != null
            ? _PredictionBody(prediction: _prediction!)
            : const SizedBox.shrink(),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.close')),
        ),
        // 仅在预测结束且账号未禁用该功能时展示底部重新预测按钮。
        if (!_loading && !_accountDisabled)
          FilledButton.icon(
            onPressed: _runPrediction,
            icon: const Icon(Icons.refresh, size: 18),
            label: Text(l10n.t('sentiment.actions.retryPredict')),
          ),
      ],
    );
  }
}

/// 预测进行中的水平加载指示器视图。
class _LoadingBody extends StatelessWidget {
  const _LoadingBody({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        const SizedBox.square(
          dimension: 20,
          child: CircularProgressIndicator(strokeWidth: 2),
        ),
        const SizedBox(width: 12),
        Expanded(child: Text(message)),
      ],
    );
  }
}

/// 提示性信息卡片，用于展示账号未启用情感分析等非错误阻断态。
class _InfoBody extends StatelessWidget {
  const _InfoBody({
    required this.icon,
    required this.title,
    required this.message,
  });

  final IconData icon;
  final String title;
  final String message;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.5),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: theme.dividerColor),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, color: theme.colorScheme.onSurfaceVariant),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  title,
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 4),
                Text(message, style: theme.textTheme.bodyMedium),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 预测失败错误提示卡片，内置标准错误描述及重试入口。
class _ErrorBody extends StatelessWidget {
  const _ErrorBody({required this.error, required this.onRetry});

  final Object error;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: theme.colorScheme.error.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: theme.colorScheme.error.withValues(alpha: 0.3),
        ),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.error_outline, color: theme.colorScheme.error),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  l10n.t('sentiment.prediction.failed'),
                  style: theme.textTheme.titleSmall?.copyWith(
                    color: theme.colorScheme.error,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(ErrorView.describe(context, error)),
          const SizedBox(height: 12),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton(
              onPressed: onRetry,
              child: Text(l10n.t('common.retry')),
            ),
          ),
        ],
      ),
    );
  }
}

/// 情感预测结果主体视图，展示主标签、核心指标（置信度/模型/耗时）及概率降序分布条。
class _PredictionBody extends StatelessWidget {
  const _PredictionBody({required this.prediction});

  final V2SentimentPrediction prediction;

  /// 根据情感标签极性关键字映射语义颜色（积极为绿、消极为红、中性/其他取主题主色）。
  Color _labelColor(BuildContext context) {
    final normalized = prediction.label.toLowerCase();
    if (normalized.contains('positive')) return Colors.green;
    if (normalized.contains('negative')) return Colors.red;
    return Theme.of(context).colorScheme.primary;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final labelColor = _labelColor(context);
    // 将概率分布转为列表并按分值降序排列，便于直观对比最高置信分类。
    final probabilities = prediction.probabilities?.entries.toList() ?? [];
    probabilities.sort((a, b) => b.value.compareTo(a.value));

    return SingleChildScrollView(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          // 预测摘要卡片：主情感标签徽章与关键运行指标。
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: theme.colorScheme.primary.withValues(alpha: 0.06),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(
                color: theme.colorScheme.primary.withValues(alpha: 0.18),
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        l10n.t('sentiment.prediction.primaryLabel'),
                        style: theme.textTheme.labelMedium?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 10,
                        vertical: 5,
                      ),
                      decoration: BoxDecoration(
                        color: labelColor.withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(
                          color: labelColor.withValues(alpha: 0.45),
                        ),
                      ),
                      child: Text(
                        prediction.label,
                        style: theme.textTheme.labelMedium?.copyWith(
                          color: labelColor,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                _MetricRow(
                  icon: Icons.equalizer,
                  label: l10n.t('sentiment.prediction.confidence'),
                  value: '${(prediction.confidence * 100).toStringAsFixed(1)}%',
                ),
                if ((prediction.modelName ?? '').isNotEmpty)
                  _MetricRow(
                    icon: Icons.memory,
                    label: l10n.t('sentiment.prediction.model'),
                    value: prediction.modelName!,
                  ),
                if (prediction.timingMs != null)
                  _MetricRow(
                    icon: Icons.timer_outlined,
                    label: l10n.t('sentiment.prediction.timing'),
                    value: '${prediction.timingMs} ms',
                  ),
              ],
            ),
          ),
          // 全类别概率分布条形图（仅当后端返回概率字典时展示）。
          if (probabilities.isNotEmpty) ...[
            const SizedBox(height: 16),
            Text(
              l10n.t('sentiment.probabilities'),
              style: theme.textTheme.titleSmall?.copyWith(
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(height: 8),
            ...probabilities.map(
              (item) => Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  children: [
                    SizedBox(
                      width: 110,
                      child: Text(
                        item.key,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall,
                      ),
                    ),
                    Expanded(
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(999),
                        child: LinearProgressIndicator(
                          value: item.value.clamp(0, 1),
                          minHeight: 8,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    SizedBox(
                      width: 54,
                      child: Text(
                        '${(item.value * 100).toStringAsFixed(1)}%',
                        textAlign: TextAlign.right,
                        style: theme.textTheme.bodySmall,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// 预测摘要卡片内的单行键值指标项（图标 + 标签 + 值）。
class _MetricRow extends StatelessWidget {
  const _MetricRow({
    required this.icon,
    required this.label,
    required this.value,
  });

  final IconData icon;
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Row(
        children: [
          Icon(icon, size: 15, color: theme.colorScheme.onSurfaceVariant),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              '$label: $value',
              style: theme.textTheme.bodyMedium,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
        ],
      ),
    );
  }
}
