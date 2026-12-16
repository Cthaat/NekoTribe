// B23 AI 阅读辅助系列底部弹窗（文本翻译、帖子摘要、频道摘要）。
// 通过 `b23AiReadingApiProvider` 调用后端阅读能力接口，所有弹窗均内置递增请求序号防止
// 连续切换选项时的响应乱序覆盖，并将服务不可用（降级态）与普通网络错误作区分提示。

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b23_ai_reading_api.dart';

/// 打开文本翻译底部弹窗，自动根据当前界面语言推断初始目标语种并触发翻译。
Future<void> showB23TranslateSheet({
  required BuildContext context,
  required String text,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B23TranslateSheet(text: text),
  );
}

/// 打开指定帖子的 AI 摘要底部弹窗，支持在弹窗内动态切换是否包含评论上下文。
Future<void> showB23PostSummarySheet({
  required BuildContext context,
  required int postId,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B23PostSummarySheet(postId: postId),
  );
}

/// 打开指定频道的 AI 消息摘要底部弹窗，支持切换参与汇总的最近消息条数窗口。
Future<void> showB23ChannelDigestSheet({
  required BuildContext context,
  required int channelId,
  String? channelName,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B23ChannelDigestSheet(
      channelId: channelId,
      channelName: channelName,
    ),
  );
}

/// 文本翻译弹窗组件，支持在 `b23LanguageTags` 中选择目标语种并重新执行翻译。
class B23TranslateSheet extends ConsumerStatefulWidget {
  const B23TranslateSheet({super.key, required this.text});

  /// 待翻译的原始文本内容。
  final String text;

  @override
  ConsumerState<B23TranslateSheet> createState() => _B23TranslateSheetState();
}

class _B23TranslateSheetState extends ConsumerState<B23TranslateSheet> {
  String _targetLanguage = 'en';
  bool _initializedLocale = false;
  bool _loading = false;
  bool _unavailable = false;
  String? _errorText;
  B23TranslateResult? _result;
  // 递增请求令牌，用于丢弃过期异步回调，避免后发先至覆盖最新译文。
  int _requestId = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // 仅在首次依赖就绪时读取 Locale：中文界面默认译为英文，其余语境默认译为简体中文。
    if (_initializedLocale) return;
    _initializedLocale = true;
    final code = Localizations.localeOf(context).languageCode;
    _targetLanguage = code == 'zh' ? 'en' : 'zh-Hans';
    unawaited(_translate());
  }

  /// 发起翻译请求并按请求序号更新加载态、译文结果或降级错误文案。
  Future<void> _translate() async {
    final l10n = AppLocalizations.of(context);
    final req = ++_requestId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final result = await ref
          .read(b23AiReadingApiProvider)
          .translateText(
            text: widget.text,
            targetLanguage: _targetLanguage,
          );
      // 组件已卸载或已有更新的翻译请求发出时直接丢弃旧响应。
      if (!mounted || req != _requestId) return;
      setState(() => _result = result);
    } catch (e) {
      if (!mounted || req != _requestId) return;
      setState(() {
        // 服务不可用（如特性关闭/503）使用柔和中性色文案，其余异常走错误态。
        if (B23AiReadingApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b23.common.unavailable');
        } else {
          _errorText = l10n.t('b23.translate.failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() => _loading = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(500.0, MediaQuery.sizeOf(context).height * 0.72);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.translate_rounded, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b23.translate.title'),
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: l10n.t('common.close'),
                  onPressed: () => Navigator.of(context).pop(),
                  icon: const Icon(Icons.close),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: DropdownButtonFormField<String>(
                    key: const Key('b23-translate-lang-select'),
                    initialValue: _targetLanguage,
                    decoration: InputDecoration(
                      labelText: l10n.t('b23.translate.target_label'),
                      isDense: true,
                      border: const OutlineInputBorder(),
                    ),
                    items: [
                      for (final tag in b23LanguageTags)
                        DropdownMenuItem(value: tag, child: Text(tag)),
                    ],
                    onChanged: _loading
                        ? null
                        : (val) {
                            if (val == null) return;
                            setState(() => _targetLanguage = val);
                          },
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const Key('b23-translate-run'),
                  onPressed: _loading ? null : _translate,
                  child: Text(l10n.t('b23.translate.run')),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b23-translate-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : _result == null
                  ? const SizedBox.shrink()
                  : SingleChildScrollView(
                      child: SurfaceCard(
                        radius: AppRadius.card,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              _result!.targetLanguage,
                              style: theme.textTheme.labelSmall?.copyWith(
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                            const SizedBox(height: 6),
                            SelectableText(_result!.text),
                          ],
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 帖子 AI 摘要弹窗组件，支持切换是否将评论区一并纳入总结并展示溯源标签。
class B23PostSummarySheet extends ConsumerStatefulWidget {
  const B23PostSummarySheet({super.key, required this.postId});

  /// 需要生成摘要的目标帖子 ID。
  final int postId;

  @override
  ConsumerState<B23PostSummarySheet> createState() =>
      _B23PostSummarySheetState();
}

class _B23PostSummarySheetState extends ConsumerState<B23PostSummarySheet> {
  bool _includeComments = false;
  bool _loading = true;
  bool _unavailable = false;
  String? _errorText;
  B23PostSummaryResult? _result;
  // 递增请求序号，防止频繁拨动“包含评论”开关引起旧结果回写。
  int _requestId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_summarize());
  }

  /// 调用帖子摘要接口，区分空结果、服务不可用与普通异常。
  Future<void> _summarize() async {
    final req = ++_requestId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final result = await ref
          .read(b23AiReadingApiProvider)
          .summarizePost(
            postId: widget.postId,
            includeComments: _includeComments,
          );
      if (!mounted || req != _requestId) return;
      setState(() => _result = result);
    } catch (e) {
      if (!mounted || req != _requestId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B23AiReadingApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b23.common.unavailable');
        } else {
          _errorText = l10n.t('b23.post_summary.failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() => _loading = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(520.0, MediaQuery.sizeOf(context).height * 0.74);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.auto_awesome, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b23.post_summary.title'),
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: l10n.t('common.close'),
                  onPressed: () => Navigator.of(context).pop(),
                  icon: const Icon(Icons.close),
                ),
              ],
            ),
            SwitchListTile(
              key: const Key('b23-summary-include-comments'),
              dense: true,
              contentPadding: EdgeInsets.zero,
              title: Text(l10n.t('b23.post_summary.include_comments')),
              value: _includeComments,
              onChanged: _loading
                  ? null
                  : (value) {
                      setState(() => _includeComments = value);
                      unawaited(_summarize());
                    },
            ),
            const SizedBox(height: 8),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b23-summary-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : _result?.status == B23ReadingStatus.empty
                  ? Center(
                      child: Text(
                        l10n.t('b23.post_summary.empty'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    )
                  : _result?.text == null
                  ? const SizedBox.shrink()
                  : SingleChildScrollView(
                      child: SurfaceCard(
                        radius: AppRadius.card,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(_result!.text!),
                            // 当模型返回了引用的帖子或评论来源时，以紧凑 Chip 列出对应实体类型与 ID。
                            if (_result!.sources.isNotEmpty) ...[
                              const SizedBox(height: 10),
                              Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                children: [
                                  for (final src in _result!.sources)
                                    Chip(
                                      visualDensity: VisualDensity.compact,
                                      label: Text('${src.kind} #${src.id}'),
                                    ),
                                ],
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 频道最近消息 AI 摘要弹窗，支持按 10/20/30/50 条消息窗口动态重新汇总。
class B23ChannelDigestSheet extends ConsumerStatefulWidget {
  const B23ChannelDigestSheet({
    super.key,
    required this.channelId,
    this.channelName,
  });

  /// 目标频道 ID。
  final int channelId;

  /// 可选的频道名称上下文。
  final String? channelName;

  @override
  ConsumerState<B23ChannelDigestSheet> createState() =>
      _B23ChannelDigestSheetState();
}

class _B23ChannelDigestSheetState
    extends ConsumerState<B23ChannelDigestSheet> {
  int _limit = 20;
  bool _loading = true;
  bool _unavailable = false;
  String? _errorText;
  B23ChannelDigestResult? _result;
  // 递增请求序号，确保快速切换消息条数上限时仅采纳最后一次请求的结果。
  int _requestId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 按当前 `_limit` 拉取频道摘要并处理不可用/失败/空摘要分支。
  Future<void> _load() async {
    final req = ++_requestId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final result = await ref
          .read(b23AiReadingApiProvider)
          .digestChannel(channelId: widget.channelId, limit: _limit);
      if (!mounted || req != _requestId) return;
      setState(() => _result = result);
    } catch (e) {
      if (!mounted || req != _requestId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B23AiReadingApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b23.common.unavailable');
        } else {
          _errorText = l10n.t('b23.channel_digest.failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() => _loading = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(520.0, MediaQuery.sizeOf(context).height * 0.74);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.auto_awesome, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b23.channel_digest.title'),
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: l10n.t('common.close'),
                  onPressed: () => Navigator.of(context).pop(),
                  icon: const Icon(Icons.close),
                ),
              ],
            ),
            const SizedBox(height: 8),
            // 分段选择器控制参与摘要的最近消息条数，切换后立即重新请求。
            SegmentedButton<int>(
              segments: const [
                ButtonSegment(value: 10, label: Text('10')),
                ButtonSegment(value: 20, label: Text('20')),
                ButtonSegment(value: 30, label: Text('30')),
                ButtonSegment(value: 50, label: Text('50')),
              ],
              selected: {_limit},
              onSelectionChanged: (selected) {
                setState(() => _limit = selected.first);
                unawaited(_load());
              },
            ),
            const SizedBox(height: 12),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b23-digest-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : _result?.status == B23ReadingStatus.empty
                  ? Center(
                      child: Text(
                        l10n.t('b23.channel_digest.empty'),
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    )
                  : _result?.text == null
                  ? const SizedBox.shrink()
                  : SingleChildScrollView(
                      child: SurfaceCard(
                        radius: AppRadius.card,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(_result!.text!),
                            // 当摘要包含引用的频道消息来源时，以紧凑 Chip 展示来源消息 ID。
                            if (_result!.sources.isNotEmpty) ...[
                              const SizedBox(height: 10),
                              Wrap(
                                spacing: 6,
                                runSpacing: 6,
                                children: [
                                  for (final src in _result!.sources)
                                    Chip(
                                      visualDensity: VisualDensity.compact,
                                      label: Text('#${src.id}'),
                                    ),
                                ],
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
