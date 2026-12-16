// 独立的情感分析实验室页面。
// 供用户输入任意待测文本、选择模型并配置概率/元数据返回开关后实时查看预测结果；
// 页面启动时拉取服务端 SentimentFlow 配置，并尽力叠加已登录账号的个人默认参数（游客或会话失效时静默降级）。
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../data/sentiment_flow_api.dart';

/// 情感分析独立体验页面。
class SentimentScreen extends ConsumerStatefulWidget {
  const SentimentScreen({super.key});

  @override
  ConsumerState<SentimentScreen> createState() => _SentimentScreenState();
}

class _SentimentScreenState extends ConsumerState<SentimentScreen> {
  /// 待分析文本输入控制器。
  final _textController = TextEditingController();

  /// 页面列表滚动控制器，用于在预测完成后自动滚动到底部展示结果卡片。
  final _scrollController = ScrollController();

  /// 服务端返回的 SentimentFlow 集成配置。
  V2SentimentFlowConfig? _config;

  /// 最近一次提交的预测结果。
  V2SentimentPrediction? _prediction;

  /// 初始配置加载态标志。
  bool _loadingConfig = true;

  /// 是否存在正在执行中的预测请求（用于防重入与按钮禁用）。
  bool _predicting = false;

  /// 配置拉取失败时的异常对象。
  Object? _configError;

  /// 单次预测失败时的异常对象。
  Object? _predictError;

  /// 当前下拉框选中的模型 ID。
  String? _selectedModel;

  /// 请求预测时是否要求返回各类别概率分布。
  bool _returnProbabilities = true;

  /// 请求预测时是否要求返回模型推理元数据。
  bool _includeMetadata = false;

  /// 从账号设置继承的 Top-K 返回条目数限制（可选）。
  int? _topK;

  @override
  void initState() {
    super.initState();
    _loadConfig();
  }

  @override
  void dispose() {
    _textController.dispose();
    _scrollController.dispose();
    super.dispose();
  }

  /// 加载服务端集成配置，并尝试合并当前登录用户的个人偏好作为初始表单值。
  Future<void> _loadConfig() async {
    setState(() {
      _loadingConfig = true;
      _configError = null;
    });
    try {
      final c = await ref.read(sentimentFlowApiProvider).config();
      String? accountModelId;
      bool? accountReturnProbabilities;
      bool? accountIncludeMetadata;
      int? accountTopK;
      // 容错读取个人设置：游客模式或登录态失效时不阻断独立分析页面的正常使用。
      try {
        final settings = await ref.read(usersRepositoryProvider).getSettings();
        accountModelId = settings.aiSentimentModelId;
        accountReturnProbabilities = settings.aiSentimentReturnProbabilities;
        accountIncludeMetadata = settings.aiSentimentIncludeMetadata;
        accountTopK = settings.aiSentimentTopK;
      } catch (_) {
        // Standalone analysis can still work for guests or expired sessions.
      }
      if (!mounted) return;
      setState(() {
        _config = c;
        _selectedModel = _preferredModel(c, accountModelId);
        _returnProbabilities =
            accountReturnProbabilities ?? _returnProbabilities;
        _includeMetadata = accountIncludeMetadata ?? _includeMetadata;
        _topK = accountTopK;
        _loadingConfig = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _configError = e;
        _loadingConfig = false;
      });
    }
  }

  /// 计算默认选中的模型 ID。
  /// 优先级：可用列表内的账号偏好模型 -> 服务端默认模型 -> 可用列表首项；
  /// 若服务端未限制可用列表（为空），则允许直接透传账号偏好或默认模型。
  String? _preferredModel(
    V2SentimentFlowConfig config,
    String? accountModelId,
  ) {
    final available = config.availableModels;
    bool allowed(String modelId) =>
        available.isEmpty || available.contains(modelId);

    final accountModel = accountModelId?.trim();
    if (accountModel != null &&
        accountModel.isNotEmpty &&
        allowed(accountModel)) {
      return accountModel;
    }
    if (config.defaultModel.isNotEmpty && allowed(config.defaultModel)) {
      return config.defaultModel;
    }
    return available.isNotEmpty ? available.first : null;
  }

  /// 提交当前输入文本执行情感预测，成功后自动平滑滚至页面底部以便查看结果卡片。
  Future<void> _predict() async {
    final text = _textController.text.trim();
    if (text.isEmpty || _predicting) return;
    setState(() {
      _predicting = true;
      _predictError = null;
      _prediction = null;
    });
    try {
      final p = await ref
          .read(sentimentFlowApiProvider)
          .predict(
            text: text,
            modelId: _selectedModel,
            returnProbabilities: _returnProbabilities,
            includeMetadata: _includeMetadata,
            topK: _topK,
          );
      if (!mounted) return;
      setState(() {
        _prediction = p;
        _predicting = false;
      });
      // 等新结果卡片完成布局后再滚动到底部，避免 maxScrollExtent 仍是旧值。
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!_scrollController.hasClients) return;
        _scrollController.animateTo(
          _scrollController.position.maxScrollExtent,
          duration: const Duration(milliseconds: 220),
          curve: Curves.easeOut,
        );
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _predictError = e;
        _predicting = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('sentiment.title'))),
      // 按配置加载态、配置错误态、功能未开启空态和正常分析表单四态切换主体内容。
      body: _loadingConfig
          ? const LoadingView()
          : _configError != null
          ? ErrorView(error: _configError!, onRetry: _loadConfig)
          : _config == null || !_config!.enabled || !_config!.baseUrlConfigured
          ? EmptyView(message: l10n.t('sentiment.disabled'))
          : Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(
                  maxWidth: AppBreakpoints.contentMaxWidth,
                ),
                child: ListView(
                  controller: _scrollController,
                  padding: const EdgeInsets.all(16),
                  children: [
                    // 页面顶部功能说明横幅。
                    Container(
                      padding: const EdgeInsets.all(16),
                      decoration: BoxDecoration(
                        color: theme.colorScheme.primary.withValues(
                          alpha: 0.06,
                        ),
                        borderRadius: BorderRadius.circular(14),
                        border: Border.all(
                          color: theme.colorScheme.primary.withValues(
                            alpha: 0.2,
                          ),
                        ),
                      ),
                      child: Row(
                        children: [
                          Icon(
                            Icons.psychology_outlined,
                            color: theme.colorScheme.primary,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              l10n.t('sentiment.intro'),
                              style: theme.textTheme.bodyMedium,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 16),
                    // 可用模型下拉选择器（仅在服务端下发了可选模型列表时展示）。
                    if (_config!.availableModels.isNotEmpty) ...[
                      DropdownButtonFormField<String>(
                        initialValue: _selectedModel,
                        decoration: InputDecoration(
                          labelText: l10n.t('sentiment.model'),
                          prefixIcon: const Icon(Icons.memory),
                        ),
                        items: _config!.availableModels
                            .map(
                              (m) => DropdownMenuItem(value: m, child: Text(m)),
                            )
                            .toList(),
                        onChanged: (v) => setState(() => _selectedModel = v),
                      ),
                      const SizedBox(height: 12),
                    ],
                    // 待分析文本多行输入框。
                    TextField(
                      controller: _textController,
                      minLines: 5,
                      maxLines: 8,
                      decoration: InputDecoration(
                        labelText: l10n.t('sentiment.text_to_analyze'),
                        hintText: l10n.t('sentiment.text_hint'),
                      ),
                    ),
                    const SizedBox(height: 12),
                    // 推理返回选项开关卡片（概率分布与元数据）。
                    Container(
                      decoration: BoxDecoration(
                        color: theme.cardTheme.color,
                        borderRadius: BorderRadius.circular(14),
                        border: Border.all(color: theme.dividerColor),
                      ),
                      child: Column(
                        children: [
                          SwitchListTile(
                            title: Text(l10n.t('sentiment.return_probs')),
                            subtitle: Text(
                              l10n.t('sentiment.return_probs_hint'),
                            ),
                            value: _returnProbabilities,
                            onChanged: (v) =>
                                setState(() => _returnProbabilities = v),
                          ),
                          Divider(
                            height: 1,
                            indent: 16,
                            color: theme.dividerColor,
                          ),
                          SwitchListTile(
                            title: Text(l10n.t('sentiment.include_metadata')),
                            subtitle: Text(
                              l10n.t('sentiment.include_metadata_hint'),
                            ),
                            value: _includeMetadata,
                            onChanged: (v) =>
                                setState(() => _includeMetadata = v),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 16),
                    // 提交预测主按钮，请求期间展示加载指示器并禁用点击。
                    SizedBox(
                      width: double.infinity,
                      child: FilledButton.icon(
                        onPressed: _predicting ? null : _predict,
                        icon: _predicting
                            ? const SizedBox(
                                width: 16,
                                height: 16,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Icon(Icons.play_arrow_rounded),
                        label: Text(l10n.t('sentiment.predict')),
                      ),
                    ),
                    // 预测错误内联提示条。
                    if (_predictError != null) ...[
                      const SizedBox(height: 12),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 10,
                        ),
                        decoration: BoxDecoration(
                          color: theme.colorScheme.error.withValues(alpha: 0.1),
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: Row(
                          children: [
                            Icon(
                              Icons.error_outline,
                              size: 18,
                              color: theme.colorScheme.error,
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                ErrorView.describe(context, _predictError!),
                                style: TextStyle(
                                  color: theme.colorScheme.error,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                    // 预测成功后的结构化结果展示卡片。
                    if (_prediction != null) ...[
                      const SizedBox(height: 16),
                      _PredictionView(p: _prediction!),
                    ],
                  ],
                ),
              ),
            ),
    );
  }
}

/// 独立情感分析页面的结果展示卡片。
/// 依次渲染主情感标签、置信度百分比、各分类概率进度条以及扩展元数据键值对。
class _PredictionView extends StatelessWidget {
  const _PredictionView({required this.p});
  final V2SentimentPrediction p;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: theme.cardTheme.color,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: theme.dividerColor),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                l10n.t('sentiment.result'),
                style: theme.textTheme.titleSmall?.copyWith(
                  fontWeight: FontWeight.w700,
                ),
              ),
              const Spacer(),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 4,
                ),
                decoration: BoxDecoration(
                  color: theme.colorScheme.primary,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Text(
                  p.label,
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: theme.colorScheme.onPrimary,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Icon(
                Icons.equalizer,
                size: 14,
                color: theme.colorScheme.onSurfaceVariant,
              ),
              const SizedBox(width: 6),
              Text(
                '${l10n.t('sentiment.confidence')}: ${(p.confidence * 100).toStringAsFixed(1)}%',
                style: theme.textTheme.bodyMedium,
              ),
            ],
          ),
          if (p.probabilities != null) ...[
            const SizedBox(height: 16),
            Text(
              l10n.t('sentiment.probabilities'),
              style: theme.textTheme.labelMedium?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 8),
            ...p.probabilities!.entries.map((e) {
              final v = (e.value as num?)?.toDouble() ?? 0;
              return Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  children: [
                    SizedBox(
                      width: 80,
                      child: Text(
                        e.key,
                        style: theme.textTheme.bodySmall,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Expanded(
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(999),
                        child: LinearProgressIndicator(
                          value: v.clamp(0.0, 1.0),
                          minHeight: 8,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    SizedBox(
                      width: 48,
                      child: Text(
                        '${(v * 100).toStringAsFixed(1)}%',
                        style: theme.textTheme.bodySmall,
                        textAlign: TextAlign.right,
                      ),
                    ),
                  ],
                ),
              );
            }),
          ],
          if (p.metadata != null) ...[
            const SizedBox(height: 16),
            Text(
              l10n.t('sentiment.metadata'),
              style: theme.textTheme.labelMedium?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 8),
            ...p.metadata!.entries.map(
              (e) => Padding(
                padding: const EdgeInsets.symmetric(vertical: 2),
                child: Text(
                  '${e.key}: ${e.value}',
                  style: theme.textTheme.bodySmall,
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
