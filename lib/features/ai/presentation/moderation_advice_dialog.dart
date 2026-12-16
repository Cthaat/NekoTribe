// AI 审核建议入口按钮与交互对话框。
// 负责管理针对举报/内容的 AI 审核建议全生命周期：历史记录拉取与分页加载、流式生成与手动中断、
// 显式技能选择、评分反馈提交、会话删除二次确认，以及引用规则弹窗与原帖/评论路由跳转。
// 全程监听 `tokenStoreProvider` 会话变更与 `apiClientProvider` 实例切换，一旦会话变动即取消在途请求并锁定界面。

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../core/utils/group_post_link.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../data/ai_moderation_advice_api.dart';
import '../data/ai_writing_api.dart';
import '../data/moderation_rule_catalog.dart';
import 'ai_quota_notice.dart';
import 'ai_skill_metadata.dart';
import 'public_terms_dialog.dart';

/// 触发 AI 审核建议弹窗的按钮；当目标类型或 ID 不受支持时自动隐藏。
class ModerationAdviceButton extends StatelessWidget {
  const ModerationAdviceButton({
    super.key,
    required this.kind,
    required this.targetId,
  });

  /// 被审核目标的业务类型标识（例如帖子、评论或举报项）。
  final String kind;

  /// 被审核目标的主键 ID。
  final int targetId;

  @override
  Widget build(BuildContext context) {
    final target = moderationAdviceTarget(kind, targetId);
    if (target == null) return const SizedBox.shrink();
    // 提前捕获弹窗外层的 GoRouter，便于弹窗内点击引用来源时直接导航。
    final router = GoRouter.maybeOf(context);
    return OutlinedButton(
      onPressed: () => showLiquidGlassDialog<void>(
        context: context,
        builder: (_) => _ModerationAdviceDialog(target: target, router: router),
      ),
      child: Text(AppLocalizations.of(context).t('moderation.advice.title')),
    );
  }
}

/// 审核建议弹窗内互斥执行的请求类型枚举。
enum _Request { history, older, generate, feedback, remove }

/// AI 审核建议主交互弹窗，负责协调接口状态机与审核员操作。
class _ModerationAdviceDialog extends ConsumerStatefulWidget {
  const _ModerationAdviceDialog({required this.target, this.router});

  /// 标准化后的审核目标描述。
  final ModerationAdviceTarget target;

  /// 可选路由器，用于从建议引用来源跳转回对应帖子或群组帖子。
  final GoRouter? router;

  @override
  ConsumerState<_ModerationAdviceDialog> createState() =>
      _ModerationAdviceDialogState();
}

class _ModerationAdviceDialogState
    extends ConsumerState<_ModerationAdviceDialog> {
  ModerationAdviceHistory? _history;
  // 待二次确认删除的会话快照；绑定到当时的 history 对象以防误删过期会话。
  ({
    ModerationAdviceHistory history,
    String id,
    ModerationAdviceMessage? message,
  })?
  _deleteConfirm;
  // 当前唯一在途请求的取消令牌；非空时阻止并发操作。
  CancelToken? _active;
  _Request? _busy;
  bool _generating = false;
  String _preview = '';
  String? _notice;
  String _availability = 'loading';
  AiSkillAvailability? _skill;
  int? _modelConfigRevision;
  bool _explicitSkill = false;
  int _quotaRetry = 0;
  bool _expired = false;
  VoidCallback? _stopListening;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    // 初始化时若正处于登录态切换窗口，直接标记过期并阻止后续请求。
    _expired = store.isSessionChanging;
    if (_expired) _notice = 'sessionChanged';
    _stopListening = store.listenSessionChanges(_expire);
    ref.listenManual(apiClientProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    // 等待首帧挂载完成（确保 context 与本地化已就绪）后再拉取初始历史与可用性。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _load(_Request.history);
    });
  }

  @override
  void dispose() {
    _stopListening?.call();
    _active?.cancel();
    super.dispose();
  }

  /// 会话或客户端实例发生变化时立即作废当前弹窗状态并取消在途请求，防止跨账号数据串扰。
  void _expire() {
    if (!mounted || _expired) return;
    _active?.cancel();
    setState(() {
      _expired = true;
      _history = null;
      _deleteConfirm = null;
      _active = null;
      _busy = null;
      _generating = false;
      _preview = '';
      _notice = 'sessionChanged';
      _availability = 'loading';
      _skill = null;
      _modelConfigRevision = null;
      _explicitSkill = false;
    });
  }

  /// 统一串行调度历史加载、分页加载、流式生成、反馈评分与会话删除请求。
  Future<void> _load(
    _Request mode, {
    ({ModerationAdviceMessage message, ModerationRating rating})? feedback,
  }) async {
    final store = ref.read(tokenStoreProvider);
    // 严格串行互斥：有在途请求、弹窗已失效或正在切换登录态时直接忽略。
    if (_active != null || _expired || store.isSessionChanging) return;
    final previous = _history;
    // 仅当删除确认所绑定的历史对象仍是当前视图时才允许执行删除。
    final deleteId =
        mode == _Request.remove && previous == _deleteConfirm?.history
        ? _deleteConfirm?.id
        : null;
    if (mode == _Request.remove && deleteId == null) return;
    if (mode == _Request.older && previous?.older.isNotEmpty != true) return;
    if (mode == _Request.generate &&
        (previous == null || _availability != 'enabled')) {
      return;
    }
    if (mode == _Request.feedback &&
        (feedback == null ||
            feedback.message.advice == null ||
            feedback.message.rating == feedback.rating ||
            previous?.messages.contains(feedback.message) != true)) {
      return;
    }
    final client = ref.read(apiClientProvider);
    final api = AiModerationAdviceApi(client);
    final revision = store.revision;
    final token = CancelToken();
    final locale = AppLocalizations.of(context).locale.languageCode == 'en'
        ? 'en'
        : 'zh';
    // 每次异步恢复后校验该闭包，保证挂载态、取消令牌、会话修订号及客户端实例均未 drift。
    bool valid() =>
        mounted &&
        identical(_active, token) &&
        !token.isCancelled &&
        !_expired &&
        !store.isSessionChanging &&
        store.revision == revision &&
        identical(ref.read(tokenStoreProvider), store) &&
        identical(ref.read(apiClientProvider), client);
    setState(() {
      _active = token;
      _busy = mode;
      _deleteConfirm = null;
      // 评分反馈与加载更早记录需保留现有列表上下文，其余操作先清空旧历史避免展示陈旧内容。
      if (feedback == null && mode != _Request.older) _history = null;
      if (mode == _Request.history) {
        _availability = 'loading';
        _skill = null;
        _modelConfigRevision = null;
        _explicitSkill = false;
      }
      _notice = null;
    });
    // 记录流式生成是否已成功落库，用于在后续回刷历史失败时给出更准确的提示。
    var generationSaved = false;
    try {
      var insufficient = false;
      if (mode == _Request.generate && previous != null) {
        // 尚无会话时按需创建，随后以流式增量方式接收模型输出预览。
        final id =
            previous.conversationId ?? await api.create(widget.target, token);
        if (!valid()) return;
        setState(() => _generating = true);
        insufficient = !await api.generate(
          id,
          widget.target,
          locale,
          previous.sequence,
          token,
          selectSkill:
              _explicitSkill &&
              _skill?.explicitSelection == true &&
              _skill?.enabled == true,
          onDelta: (text) {
            if (valid()) setState(() => _preview += text);
          },
        );
        if (!valid()) return;
        generationSaved = !insufficient;
        setState(() {
          _generating = false;
          _preview = '';
        });
      }
      if (feedback != null && previous != null) {
        // 评分反馈走原地更新路径：成功返回确认后的消息体，返回 null 表示并发冲突需刷新。
        final confirmed = await api.rate(
          feedback.message,
          feedback.rating,
          widget.target,
          token,
        );
        if (!valid()) return;
        setState(() {
          _history = confirmed == null
              ? null
              : (
                  conversationId: previous.conversationId,
                  sequence: previous.sequence,
                  messages: [
                    for (final message in previous.messages)
                      message == feedback.message ? confirmed : message,
                  ],
                  older: previous.older,
                  latestSequences: previous.latestSequences,
                );
          _notice = confirmed == null ? 'conflict' : 'feedbackSaved';
        });
        return;
      }
      if (deleteId != null) {
        await api.remove(deleteId, token);
        if (!valid()) return;
      }
      // 全量拉取历史时并发查询审核 AI 工作流可用性与技能版本，减少等待耗时。
      final statusRequest = mode == _Request.history
          ? _readAvailability(AiWritingApi(client), token, valid)
          : Future<void>.value();
      final history = mode == _Request.older && previous != null
          ? await api.older(previous, widget.target, token)
          : await api.history(widget.target, token);
      if (!valid()) return;
      setState(() {
        _history = history;
        if (insufficient) _notice = 'insufficient';
        if (deleteId != null) _notice = 'deleted';
      });
      await statusRequest;
    } catch (error) {
      if (!valid()) return;
      final status = error is ApiException ? error.statusCode : null;
      // 生成阶段命中限流/配额不足时保留原历史并展示等待重试倒计时提示。
      final retry = mode == _Request.generate ? aiQuotaRetry(error) : null;
      setState(() {
        if (retry != null) {
          _quotaRetry = retry;
          _history = previous;
          _notice = 'quota';
          return;
        }
        _history = null;
        if (deleteId != null) {
          // 删除接口异常时无法确定服务端是否已删，提示未知状态由用户刷新确认。
          _notice = 'deleteUnknown';
          return;
        }
        _notice = switch (status) {
          // 若建议已落库但随后刷新历史因非权限/不存在错误失败，提示用户结果已保存可重试刷新。
          _
              when generationSaved &&
                  status != 401 &&
                  status != 403 &&
                  status != 404 =>
            'generationSaved',
          409 => 'conflict',
          404 when feedback != null => 'conflict',
          503 => feedback != null ? 'feedbackUnavailable' : 'unavailable',
          401 || 403 => 'forbidden',
          _ => feedback != null ? 'feedbackFailed' : 'failed',
        };
      });
    } finally {
      if (mounted && identical(_active, token)) {
        setState(() {
          _active = null;
          _busy = null;
          _generating = false;
          _preview = '';
        });
      }
    }
  }

  /// 进入删除二次确认状态；传入 `message` 表示删除对应历史旧会话，省略则删除当前主会话。
  void _askDelete([ModerationAdviceMessage? message]) {
    final history = _history;
    if (_busy != null || _expired || history == null) return;
    if (message != null && !history.messages.contains(message)) return;
    final id = message?.conversationId ?? history.conversationId;
    if (id != null) {
      setState(
        () => _deleteConfirm = (history: history, id: id, message: message),
      );
    }
  }

  /// 主动取消正在进行的流式生成请求并清理预览文本。
  void _stopGeneration() {
    if (!_generating || _active == null) return;
    _active!.cancel();
    setState(() {
      _active = null;
      _busy = null;
      _generating = false;
      _preview = '';
      _notice = 'generationStopped';
    });
  }

  /// 读取本地资源中的社区审核规则文档并弹出条款详情对话框。
  void _openRule(ModerationRule reference) {
    final l10n = AppLocalizations.of(context);
    final rule = readModerationRule(
      reference,
      bundle: DefaultAssetBundle.of(context),
    );
    showDialog<void>(
      context: context,
      builder: (_) =>
          PublicTermsDialog(title: _ruleLabel(l10n, reference), document: rule),
    );
  }

  /// 根据建议引用的来源实体构造普通帖子或群组帖子路由（可选附带评论定位参数）并跳转。
  void _openSource(ModerationAdviceSource source) {
    if (!mounted ||
        _expired ||
        ref.read(tokenStoreProvider).isSessionChanging) {
      return;
    }
    final groupId = source.groupId;
    final commentId = source.commentId;
    final location = groupId == null
        ? Uri(
            path: '/posts/${source.postId}',
            queryParameters: commentId == null
                ? null
                : {'comment': '$commentId'},
          ).toString()
        : groupPostLocation((
            groupId: groupId,
            postId: source.postId,
            commentId: commentId,
          ));
    widget.router?.push<void>(location);
  }

  /// 查询审核工作流开关、moderation 技能配置与模型配置修订号；查询异常时降级为 `unknown`。
  Future<void> _readAvailability(
    AiWritingApi api,
    CancelToken token,
    bool Function() valid,
  ) async {
    String state;
    AiSkillAvailability? skill;
    int? modelConfigRevision;
    try {
      final flags = await api.availabilityWithCancel(token);
      state = flags.workflowStatus(forModeration: true);
      skill = flags.skills['moderation'];
      modelConfigRevision = flags.modelConfigRevision;
    } catch (_) {
      state = 'unknown';
    }
    if (valid()) {
      setState(() {
        _availability = state;
        _skill = skill;
        _modelConfigRevision = modelConfigRevision;
      });
    }
  }

  /// 格式化规则展示文案，版本哈希截取前 8 位便于界面紧凑展示。
  String _ruleLabel(AppLocalizations l10n, ModerationRule rule) => l10n
      .t('moderation.advice.rule')
      .replaceAll('{id}', '${rule.id}')
      .replaceAll('{version}', rule.version.substring(0, 8));

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final material = MaterialLocalizations.of(context);
    String label(String key) => l10n.t('moderation.advice.$key');
    String timestamp(String raw) {
      final date = DateTime.tryParse(raw)?.toLocal();
      if (date == null) return '';
      final time = material.formatTimeOfDay(TimeOfDay.fromDateTime(date));
      return '${material.formatShortDate(date)} $time';
    }

    // 优先展示正在进行的请求状态，空闲时回落至结果提示文案。
    final status = switch (_busy) {
      _Request.history || _Request.older => 'loading',
      _Request.generate => 'generating',
      _Request.feedback => 'feedbackSaving',
      _Request.remove => 'deleting',
      null => _notice,
    };
    final history = _history;
    final confirmation = _deleteConfirm;
    // 记录已展示删除按钮的旧会话 ID，保证同一历史会话只渲染一个删除入口。
    final historicalConversations = <String>{};
    final availability = _availability;
    return LiquidGlassAlertContent(
      title: Text(label('title')),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (!_expired) ...[
            Text(label('description')),
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              children: [
                FilledButton.tonal(
                  onPressed:
                      _busy == null &&
                          history != null &&
                          availability == 'enabled'
                      ? () => _load(_Request.generate)
                      : null,
                  child: Text(label('generate')),
                ),
                if (_generating)
                  OutlinedButton(
                    key: const Key('moderation-advice-stop'),
                    onPressed: _stopGeneration,
                    child: Text(label('stopGeneration')),
                  ),
                TextButton(
                  onPressed: _busy == null
                      ? () => _load(_Request.history)
                      : null,
                  child: Text(label('refresh')),
                ),
                if (history?.conversationId != null && _deleteConfirm == null)
                  OutlinedButton(
                    onPressed: _busy == null ? () => _askDelete() : null,
                    child: Text(label('deleteConversation')),
                  ),
              ],
            ),
            if (_generating && _preview.isNotEmpty)
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 160),
                child: SingleChildScrollView(child: Text(_preview)),
              ),
            if (confirmation != null)
              Text(
                label(
                  confirmation.message == null
                      ? 'deletePrompt'
                      : 'deleteHistoricalPrompt',
                ),
              ),
            if (confirmation?.message case final message?)
              Text(timestamp(message.createdAt)),
            if (_skill != null || _modelConfigRevision != null)
              AiSkillMetadata(
                skill: _skill,
                modelConfigRevision: _modelConfigRevision,
              ),
            if (_skill?.explicitSelection == true && _skill?.enabled == true)
              CheckboxListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(l10n.t('ai.availability.select_explicitly')),
                value: _explicitSkill,
                onChanged: _busy == null && availability == 'enabled'
                    ? (value) => setState(() => _explicitSkill = value == true)
                    : null,
              ),
            if (availability != 'enabled')
              Semantics(
                liveRegion: true,
                child: Text(l10n.t('ai.availability.$availability')),
              ),
          ],
          if (status != null)
            Semantics(
              liveRegion: true,
              child: Text(
                status == 'quota'
                    ? aiQuotaNotice(l10n, _quotaRetry)
                    : label(status),
              ),
            ),
          if (history != null && _deleteConfirm == null) ...[
            if (status == null && history.messages.isEmpty)
              Text(label('empty')),
            for (final message in history.messages) ...[
              const Divider(),
              Text(
                timestamp(message.createdAt),
                style: Theme.of(context).textTheme.bodySmall,
              ),
              // 非当前主会话的历史消息组，仅在其首次出现时渲染历史会话删除按钮。
              if (message.conversationId != history.conversationId &&
                  historicalConversations.add(message.conversationId))
                OutlinedButton(
                  onPressed: _busy == null ? () => _askDelete(message) : null,
                  child: Text(label('deleteHistoricalConversation')),
                ),
              if (message.advice case final advice?) ...[
                Text(
                  '${label('risk.${advice.risk}')} · ${label('recommendation.${advice.recommendation}')}',
                  style: Theme.of(context).textTheme.titleSmall,
                ),
                SelectableText(advice.reason),
                Text(
                  label('analysis.${advice.analysisMode.name}'),
                  style: Theme.of(context).textTheme.bodySmall,
                ),
                if (widget.router != null && advice.source != null)
                  TextButton(
                    onPressed: () => _openSource(advice.source!),
                    child: Text(label('openSource')),
                  ),
                if (message.modelVersion case final version?)
                  Text(
                    '${l10n.t('ai.modelVersion')} · $version',
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                if (message.configRevision case final revision?)
                  Text(
                    l10n
                        .t('ai.replyConfigRevision')
                        .replaceAll('{revision}', '$revision'),
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                for (final rule in advice.rules)
                  TextButton(
                    onPressed: () => _openRule(rule),
                    child: Text(_ruleLabel(l10n, rule)),
                  ),
                Semantics(
                  container: true,
                  label: label('feedbackLabel'),
                  child: Wrap(
                    spacing: 8,
                    children: [
                      for (final rating in ModerationRating.values)
                        ChoiceChip(
                          key: ValueKey('rating-${message.id}-${rating.name}'),
                          label: Text(label('feedback.${rating.name}')),
                          selected: rating == message.rating,
                          onSelected: _busy != null
                              ? null
                              : (selected) {
                                  if (selected) {
                                    _load(
                                      _Request.feedback,
                                      feedback: (
                                        message: message,
                                        rating: rating,
                                      ),
                                    );
                                  }
                                },
                        ),
                    ],
                  ),
                ),
              ] else
                Text(label('expired')),
            ],
            if (history.older.isNotEmpty)
              TextButton(
                onPressed: _busy == null ? () => _load(_Request.older) : null,
                child: Text(l10n.t('chat.dm.load_older')),
              ),
          ],
        ],
      ),
      actions: [
        if (_deleteConfirm == null)
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: Text(l10n.t('common.close')),
          )
        else ...[
          TextButton(
            onPressed: () => setState(() => _deleteConfirm = null),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => _load(_Request.remove),
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(context).colorScheme.error,
              foregroundColor: Theme.of(context).colorScheme.onError,
            ),
            child: Text(label('confirmDelete')),
          ),
        ],
      ],
    );
  }
}
