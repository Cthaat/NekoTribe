// 通用 AI 写作助手与社区知识问答双模式对话页面（含路由状态隔离包装器）。
// 核心能力涵盖：
// 1. 路由 URL `?conversation=` 双向同步与局部导航去抖（`AiWritingRouteScreen`）；
// 2. 写作模式（起草/润色/标签/摘要）指令拼装、发帖草稿箱回填联动与回复一键应用；
// 3. 知识问答作用域切换（公开社区 / 已加入小组）、严格检索词校验与多类型来源引用跳转；
// 4. 顺序分页/旧版前向扫描兼容、消息序号一致性校验、SSE 流式生成与取消、对账重试及会话变更熔断。
import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart' show CancelToken;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/motion/skeleton.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/pill_tag.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/ai_conversation_link.dart';
import '../../groups/domain/group_models.dart';
import '../../posts/domain/post_models.dart';
import '../../posts/presentation/compose_post_screen.dart';
import '../data/ai_conversation_page.dart';
import '../data/ai_writing_api.dart';
import '../data/moderation_rule_catalog.dart';
import 'ai_quota_notice.dart';
import 'ai_skill_metadata.dart';
import 'public_terms_dialog.dart';

/// 单条发往后端 AI 对话消息的 UTF-8 字节上限（64 KB）。
const _messageMaxBytes = 65536;

/// AI 写作/知识问答路由壳组件。
/// 负责区分“页面内部主动同步 URL 参数”与“外部路由跳转切换会话”：
/// 外部跳转改变 `conversationId` 时递增 `_screenVersion` 强制重建子页面以彻底隔离状态。
class AiWritingRouteScreen extends StatefulWidget {
  const AiWritingRouteScreen({
    super.key,
    required this.conversationId,
    this.knowledge = false,
  });

  /// 路由查询参数解析得到的目标会话 ID（为空表示新建会话）。
  final String? conversationId;

  /// 是否启用社区知识问答模式（`false` 为通用 AI 写作助手模式）。
  final bool knowledge;

  @override
  State<AiWritingRouteScreen> createState() => _AiWritingRouteScreenState();
}

class _AiWritingRouteScreenState extends State<AiWritingRouteScreen> {
  /// 子组件 `ValueKey` 版本号，外部切换会话时自增以重建全新的 `AiWritingScreen` 状态。
  int _screenVersion = 0;

  /// 记录由子页面主动同步到路由的最近一次会话 ID，用于识别并忽略自触发的 `didUpdateWidget`。
  ({String? id})? _localNavigation;

  @override
  void didUpdateWidget(AiWritingRouteScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.conversationId == widget.conversationId) return;
    final local = _localNavigation;
    _localNavigation = null;
    // 仅当新路由参数并非本页刚刚主动写入的会话 ID 时，才递增版本号重建页面。
    if (local == null || local.id != widget.conversationId) _screenVersion++;
  }

  @override
  Widget build(BuildContext context) => AiWritingScreen(
    key: ValueKey(_screenVersion),
    knowledge: widget.knowledge,
    initialConversationId: widget.conversationId,
    onCurrentConversationLink: (id) => _localNavigation = (id: id),
  );
}

/// AI 写作助手与社区知识问答核心交互页面。
class AiWritingScreen extends ConsumerStatefulWidget {
  const AiWritingScreen({
    super.key,
    this.knowledge = false,
    this.initialConversationId,
    this.initialDiscussion,
    this.composerDraft,
    this.onCurrentConversationLink,
  });

  /// `true` 表示社区知识问答模式，`false` 表示 AI 写作助手模式。
  final bool knowledge;

  /// 初始需恢复的历史会话 ID（可选）。
  final String? initialConversationId;

  /// 从帖子讨论页带入的预填内容，初始化时自动切换为摘要模式。
  final String? initialDiscussion;

  /// 从发帖编辑器带入的草稿文本；非空时点击“应用”将直接 `pop` 返回结果而不另开新页。
  final String? composerDraft;

  /// 当前页主动更新 URL 会话参数时的回调，用于通知外层 `AiWritingRouteScreen` 避免自重建。
  final void Function(String?)? onCurrentConversationLink;
  @override
  ConsumerState<AiWritingScreen> createState() => _AiWritingScreenState();
}

/// 写作助手预设模式：自由起草、润色改写、提取标签、内容摘要。
enum _WritingMode { draft, polish, tags, summary }

class _AiWritingScreenState extends ConsumerState<AiWritingScreen> {
  /// 主提问/待处理文案输入控制器。
  final _input = TextEditingController();

  /// 知识问答模式下的检索短语输入控制器。
  final _search = TextEditingController();

  /// 顶部悬浮控件区动态测量高度，用于为底层消息列表留出顶部内边距避免遮挡。
  double _topControlsHeight = 0;

  /// 底部悬浮输入岛动态测量高度，用于为消息列表留出底部内边距。
  double _composerHeight = 148;

  /// 尚未创建会话前用户预设的对话标题草稿。
  String _titleDraft = '';

  /// 当前选中的写作助手模式（仅非知识模式下生效）。
  _WritingMode _writingMode = _WritingMode.draft;

  /// 当前已绑定到后端的会话 ID。
  String? _conversation;

  /// 知识问答模式当前的检索作用域（公开社区或指定小组）。
  AiKnowledgeScope _knowledgeScope = AiKnowledgeScope.public;

  /// 小组知识作用域下选中的目标小组 ID。
  int? _scopeGroupId;

  /// 小组知识作用域下选中的目标小组名称（用于按钮展示）。
  String? _scopeGroupName;

  /// 当前知识作用域是否已配置就绪（小组模式下必须先选定具体小组）。
  bool get _scopeReady =>
      _knowledgeScope != AiKnowledgeScope.group || _scopeGroupId != null;

  /// 当前会话已加载的消息列表（按序号升序存放）。
  List<AiWritingMessage> _messages = [];

  /// 旧版服务端兼容标记：当后端忽略 `before_sequence` 时改用前向滑动窗口分页。
  bool _forwardOnly = false;

  /// 是否已拉取至会话最开头一页。
  bool _oldestPageComplete = false;

  /// 判断是否存在更早的历史消息可供向上加载。
  bool get _hasOlderMessages =>
      !_oldestPageComplete && (_messages.firstOrNull?.sequence ?? 0) > 1;

  /// 是否有在途网络操作（发送、恢复、刷新、翻页、删除等）。
  bool _busy = false;

  /// 本地消息可能落后或与服务端存在未对齐状态，需触发 `_reconcile` 刷新。
  bool _needsRefresh = false;

  /// 本次生成已在服务端落库但最终权威消息回读尚未成功，防止用户重复触发生成。
  bool _savedReplyPending = false;

  /// 底部状态/错误提示对应的本地化键名（`'quota'` 表示配额限流特殊分支）。
  String? _notice;

  /// 配额限流冷却秒数。
  int _quotaRetry = 0;

  /// 小组引用跳转的递增请求序号，用于丢弃被新点击覆盖的过期异步回调。
  int _groupCitationRequest = 0;

  /// 会话变更或 API Provider 替换后触发的页面过期熔断标记。
  bool _expired = false;

  /// 用户是否勾选显式指定当前能力对应的后端 AI 技能。
  bool _explicitSkill = false;

  /// 当前正在执行的 SSE 流式生成取消令牌。
  CancelToken? _generation;

  /// 刚完成复制的助手消息 ID，用于驱动按钮短时勾选动画反馈。
  String? _copiedMessageId;

  /// 复位 `_copiedMessageId` 动画状态的计时器。
  Timer? _copyFeedbackTimer;

  /// SSE 流式生成期间实时累积的增量预览文本。
  String _preview = '';

  /// 注销 `tokenStoreProvider` 会话变更监听的释放回调。
  VoidCallback? _stopListening;

  /// 当前由本页打开的作用域模态弹窗路由引用，供页面销毁或会话过期时自动关闭。
  Route<Object?>? _dialog;

  /// 页面仍处于挂载且未发生会话过期熔断的有效态。
  bool get _active => mounted && !_expired;

  /// 打开知识问答中的小组帖子/评论引用。
  /// 跳转前先向后端核查小组激活状态、公开性或当前用户小组活跃成员资格，
  /// 并通过 `current()` 快照闭包防止异步返回期间切换账号、离开页面或发生新点击导致误跳。
  Future<void> _openGroupCitation(AiKnowledgeCitation source) async {
    final groupId = source.groupId, postId = source.postId;
    if (!_active || _busy || groupId == null || postId == null) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final config = ref.read(appConfigProvider);
    final groups = ref.read(groupsApiProvider);
    final revision = store.revision;
    final request = ++_groupCitationRequest;
    // 多重上下文一致性断言：校验请求序号、会话版本、Provider 实例、顶层路由及引用来源仍存在。
    bool current() =>
        _active &&
        !_busy &&
        request == _groupCitationRequest &&
        !store.isSessionChanging &&
        store.revision == revision &&
        identical(ref.read(tokenStoreProvider), store) &&
        identical(ref.read(appConfigProvider), config) &&
        identical(ref.read(groupsApiProvider), groups) &&
        ModalRoute.of(context)?.isCurrent != false &&
        _messages.any((message) => message.citations.contains(source));

    try {
      final group = await groups.getGroupById(groupId);
      if (!current()) return;
      // 仅允许跳转公开活跃小组，或当前已选中且具备活跃成员身份的目标私密小组。
      if (group.groupId == groupId &&
          (group.privacy == 'public' ||
              (_knowledgeScope == AiKnowledgeScope.group &&
                  _scopeGroupId == groupId &&
                  group.membership.isMember &&
                  group.membership.status == 'active')) &&
          group.isActive == 1 &&
          group.slug.isNotEmpty) {
        final path = '/groups/${Uri.encodeComponent(group.slug)}/posts/$postId';
        final comment = source.kind == 'group_comment'
            ? '?comment=${source.id}'
            : '';
        unawaited(context.push<void>('$path$comment'));
        return;
      }
    } on Exception {
      if (!current()) return;
    }
    final l10n = AppLocalizations.of(context);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(l10n.t('ai.groupDraft.sourceUnavailable'))),
    );
  }

  /// 将指定助手回复复制到系统剪贴板，并在 1.8 秒内展示按钮内联“已复制”动效与提示条。
  Future<void> _copyReply(String messageId, String text) async {
    if (!_active || ref.read(tokenStoreProvider).isSessionChanging) return;
    final l10n = AppLocalizations.of(context);
    String feedback;
    var copied = false;
    try {
      await Clipboard.setData(ClipboardData(text: text));
      feedback = 'ai.writing.reply_copied';
      copied = true;
    } catch (_) {
      feedback = 'ai.writing.copy_failed';
    }
    if (_active) {
      if (copied) {
        _copyFeedbackTimer?.cancel();
        setState(() => _copiedMessageId = messageId);
        _copyFeedbackTimer = Timer(const Duration(milliseconds: 1800), () {
          if (mounted) setState(() => _copiedMessageId = null);
        });
      }
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t(feedback))));
    }
  }

  /// 将符合 280 字限制的写作回复应用为帖子正文：
  /// 若从发帖编辑器带入草稿则直接 `pop` 回传文本；否则推入新的 `ComposePostScreen`。
  void _useAsPost(String text) {
    if (!_active ||
        widget.knowledge ||
        text.trim().isEmpty ||
        text.length > 280) {
      return;
    }
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    if (widget.composerDraft != null) {
      Navigator.of(context).pop(text);
      return;
    }
    final revision = tokens.revision;
    final config = ref.read(appConfigProvider);
    Navigator.of(context).push(
      MaterialPageRoute<V2Post>(
        builder: (_) {
          // 在新路由真正构建时再次核验会话快照，防止切号期间将旧账号草稿带入发帖页。
          final draft =
              _active &&
                  !tokens.isSessionChanging &&
                  tokens.revision == revision &&
                  identical(ref.read(tokenStoreProvider), tokens) &&
                  identical(ref.read(appConfigProvider), config)
              ? text
              : null;
          return ComposePostScreen(initialDraft: draft);
        },
      ),
    );
  }

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopListening = store.listenSessionChanges(_expire);
    final id = widget.initialConversationId;
    final discussion = widget.initialDiscussion;
    final draft = widget.composerDraft;
    // 无初始会话 ID 时按来源预填输入内容并自动匹配默认写作模式（草稿->润色，讨论->摘要）。
    if (!_expired && !widget.knowledge && id == null && draft != null) {
      _input.text = draft;
      if (draft.trim().isNotEmpty) _writingMode = _WritingMode.polish;
    } else if (!_expired &&
        !widget.knowledge &&
        id == null &&
        discussion != null) {
      _input.text = discussion;
      _writingMode = _WritingMode.summary;
    }
    if (id != null) _restoreConversation(id);
  }

  /// 通过微任务安全移除由本页托管的模态弹窗路由，避免在生命周期回调中同步修改路由栈报错。
  void _dismissDialog() {
    final dialog = _dialog;
    _dialog = null;
    if (dialog != null) {
      scheduleMicrotask(() {
        if (dialog.isActive) dialog.navigator?.removeRoute(dialog);
      });
    }
  }

  /// 会话失效或核心 Provider 重建时的熔断处理：中止流式生成、关闭托管弹窗并清空所有输入与消息。
  void _expire() {
    if (!_active) return;
    _generation?.cancel();
    _dismissDialog();
    _input.clear();
    _search.clear();
    setState(() {
      _expired = true;
      _explicitSkill = false;
      _conversation = null;
      _titleDraft = '';
      _messages = [];
      _notice = null;
    });
  }

  /// 展示受本页生命周期与会话守卫托管的弹窗，确保同一时刻最多打开一个弹窗且随 `_expire` 自动关闭。
  Future<T?> _showScopedDialog<T>({required WidgetBuilder builder}) async {
    if (!_active || _dialog != null) return null;
    final navigator = Navigator.of(context, rootNavigator: true);
    final route = DialogRoute<T>(
      context: context,
      builder: builder,
      themes: InheritedTheme.capture(from: context, to: navigator.context),
    );
    _dialog = route;
    try {
      return await navigator.push(route);
    } finally {
      if (identical(_dialog, route)) _dialog = null;
    }
  }

  /// 从应用资源包读取对应版本的社区规则条款文档，并以托管弹窗形式展示。
  void _openTerms(AiKnowledgeCitation source, String title) {
    final version = source.version;
    if (!_active || _dialog != null || version == null) return;
    final document = readModerationRule((
      id: source.id,
      version: version,
    ), bundle: DefaultAssetBundle.of(context));
    _showScopedDialog<void>(
      builder: (_) => PublicTermsDialog(title: title, document: document),
    );
  }

  /// 综合功能开关与推理后端可用标志，判断当前模式（写作/知识问答）是否具备生成条件。
  bool _generationEnabled(AsyncValue<AiAvailability> availability) {
    if (availability.isLoading || availability.hasError) return false;
    final flags = availability.asData?.value;
    return (widget.knowledge ? flags?.knowledge : flags?.writing) == true &&
        (widget.knowledge
                ? flags?.inference?.knowledge
                : flags?.inference?.writing) !=
            false;
  }

  @override
  void dispose() {
    _copyFeedbackTimer?.cancel();
    _generation?.cancel();
    _stopListening?.call();
    _dismissDialog();
    _input.dispose();
    _search.dispose();
    super.dispose();
  }

  /// 重新拉取当前会话的最新一页权威消息，并清除待刷新/待回读标记。
  Future<void> _refresh() async {
    final id = _conversation;
    if (!_active || id == null) return;
    final recent = await _readRecent(id);
    if (!_active) return;
    setState(() {
      _messages = recent.messages;
      _oldestPageComplete = recent.messages.length < 50;
      _forwardOnly = recent.forwardOnly;
      _needsRefresh = false;
      _savedReplyPending = false;
    });
  }

  /// 统一处理 404 会话缺失异常：清空已失效会话上下文、按需回填用户刚提交的内容并移除 URL 会话参数。
  bool _forgetMissing(String? id, Object error, {String? submitted}) {
    if (!_active || id == null || error is! ApiException || !error.isNotFound) {
      return false;
    }
    final linked = _conversation == id || widget.initialConversationId == id;
    if (_conversation == id && _input.text.isEmpty && submitted != null) {
      _input.text = submitted;
    }
    setState(() {
      if (_conversation == id) {
        _conversation = null;
        _messages = [];
        _needsRefresh = false;
        _savedReplyPending = false;
      }
      _notice = 'ai.writing.conversation_missing';
    });
    if (linked) _updateLocation(null);
    return true;
  }

  /// 拉取单页消息并执行防御性契约校验（页长不超过 50，且序号严格单调递增并落在 `(after, before)` 区间）。
  Future<List<AiWritingMessage>> _readMessagePage(
    String id, {
    int after = 0,
    int? before,
  }) async {
    final api = ref.read(aiWritingApiProvider);
    final page = await api.listMessages(
      id,
      afterSequence: after,
      beforeSequence: before,
    );
    if (!_active) return const [];
    if (page.length > 50) {
      throw const FormatException('Invalid AI history size');
    }
    for (final message in page) {
      if (message.sequence <= after ||
          (before != null && message.sequence >= before)) {
        throw const FormatException('Invalid AI history order');
      }
      after = message.sequence;
    }
    return page;
  }

  /// 旧版服务端兼容扫描：从前向后逐页读取并维持最多 50 条序号小于 `before` 的尾部滑动窗口。
  Future<List<AiWritingMessage>> _readForwardWindow(
    String id, {
    List<AiWritingMessage> initial = const [],
    int before = 10000000000,
  }) async {
    final entries = [...initial];
    var after = entries.lastOrNull?.sequence ?? 0;
    while (_active) {
      final page = await _readMessagePage(id, after: after);
      entries.addAll(page.where((message) => message.sequence < before));
      if (entries.length > 50) entries.removeRange(0, entries.length - 50);
      final last = page.lastOrNull?.sequence ?? after;
      if (page.length < 50 || last >= before) return entries;
      after = last;
    }
    return const [];
  }

  /// 读取会话最近一页消息，并通过首满页序号特征自动探测后端是否不支持 `before_sequence`。
  Future<({List<AiWritingMessage> messages, bool forwardOnly})> _readRecent(
    String id,
  ) async {
    final recent = await _readMessagePage(id, before: 10000000000);
    // Older servers ignore before_sequence and may return their first full page.
    // 若返回满 50 条且首条序号为 1，说明旧服务端忽略了 before_sequence，切换为前向窗口扫描。
    final forwardOnly = recent.length == 50 && recent.first.sequence == 1;
    final messages = forwardOnly
        ? await _readForwardWindow(id, initial: recent)
        : recent;
    return (messages: messages, forwardOnly: forwardOnly);
  }

  /// 读取早于 `before` 序号的前一页消息；在 `_forwardOnly` 兼容模式下优先尝试邻近区间，遇到序号空洞时回退全扫描。
  Future<List<AiWritingMessage>> _readOlder(String id, int before) async {
    if (!_forwardOnly) return _readMessagePage(id, before: before);
    final after = before > 51 ? before - 51 : 0;
    final nearby = (await _readMessagePage(
      id,
      after: after,
    )).where((message) => message.sequence < before).toList();
    // A sequence gap can leave part or all of the page outside this range.
    // 若消息序号存在空洞导致邻近窗口不足 50 条且未触达起点，则从头前向扫描补齐完整窗口。
    return after == 0 || nearby.length == 50
        ? nearby
        : _readForwardWindow(id, before: before);
  }

  /// 加载当前会话更早的一页历史消息并拼接到 `_messages` 前端。
  Future<void> _loadOlderMessages() async {
    final id = _conversation;
    if (!_active ||
        _busy ||
        _savedReplyPending ||
        id == null ||
        !_hasOlderMessages) {
      return;
    }
    final before = _messages.first.sequence;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final page = await _readOlder(id, before);
      if (!_active) return;
      setState(() {
        _messages = [...page, ..._messages];
        _oldestPageComplete = page.length < 50;
      });
    } catch (error) {
      if (!_forgetMissing(id, error) && _active) {
        setState(() => _notice = 'ai.writing.history_failed');
      }
    } finally {
      if (_active) setState(() => _busy = false);
    }
  }

  /// 打开历史会话选择弹窗；选中当前会话时执行对账，选中其他会话时优先同步路由否则直接恢复。
  Future<void> _openHistory() async {
    if (!_active || _busy || !_scopeReady) return;
    final id = await _showScopedDialog<String>(
      builder: (_) => _HistoryDialog(
        api: ref.read(aiWritingApiProvider),
        knowledge: widget.knowledge,
        knowledgeScope: widget.knowledge ? _knowledgeScope : null,
        groupId: _scopeGroupId,
      ),
    );
    if (!_active || id == null) return;
    if (id == _conversation) {
      await _reconcile();
      return;
    }
    if (_updateLocation(id)) return;
    await _restoreConversation(id);
  }

  /// 切换知识问答作用域（公开社区或指定小组），同时重置当前会话、消息列表与搜索词。
  void _setKnowledgeScope(AiKnowledgeScope scope, [V2Group? group]) {
    if (!_active ||
        _busy ||
        (_knowledgeScope == scope && _scopeGroupId == group?.groupId)) {
      return;
    }
    _search.clear();
    setState(() {
      _knowledgeScope = scope;
      _scopeGroupId = group?.groupId;
      _scopeGroupName = group?.name;
      _conversation = null;
      _titleDraft = '';
      _messages = [];
      _forwardOnly = false;
      _oldestPageComplete = false;
      _needsRefresh = false;
      _savedReplyPending = false;
      _notice = null;
    });
    _updateLocation(null);
  }

  /// 分页拉取当前用户所有已加入且活跃的小组并弹出选择器，确认后切换为该小组的知识库作用域。
  Future<void> _chooseKnowledgeGroup() async {
    if (!_active || _busy || _dialog != null) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(groupsApiProvider);
    Future<List<V2Group>> loadGroups() async {
      final groups = <V2Group>[];
      for (var page = 1; _active; page++) {
        final result = await api.myGroups(page: page, size: 50);
        if (!_active) return const [];
        groups.addAll(
          result.items.where(
            (group) =>
                group.isActive == 1 &&
                group.membership.isMember &&
                group.membership.status == 'active',
          ),
        );
        if (!result.hasNext || result.items.isEmpty) break;
      }
      return groups;
    }

    final groups = loadGroups();
    final selected = await _showScopedDialog<V2Group>(
      builder: (dialogContext) => SimpleDialog(
        title: Text(l10n.t('ai.knowledge.scope.choose_group')),
        children: [
          FutureBuilder<List<V2Group>>(
            future: groups,
            builder: (context, result) {
              if (result.connectionState != ConnectionState.done) {
                return const Padding(padding: EdgeInsets.all(16), child: ListTileSkeleton());
              }
              final active = result.data ?? const [];
              if (active.isEmpty) {
                return Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(
                    l10n.t(
                      result.hasError
                          ? 'ai.writing.history_failed'
                          : 'ai.knowledge.scope.no_groups',
                    ),
                  ),
                );
              }
              return Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final group in active)
                    SimpleDialogOption(
                      onPressed: () => Navigator.of(dialogContext).pop(group),
                      child: Text(group.name),
                    ),
                ],
              );
            },
          ),
        ],
      ),
    );
    if (selected != null) _setKnowledgeScope(AiKnowledgeScope.group, selected);
  }

  /// 将当前会话 ID 无痕同步至路由查询参数 `?conversation=`，返回 `true` 表示确实触发了导航更新。
  /// 通过 `Router.neglect` 避免污染浏览器历史栈，并通知 `onCurrentConversationLink` 防止外层壳组件自重建。
  bool _updateLocation(String? id) {
    if (!_active ||
        widget.composerDraft != null ||
        ModalRoute.of(context)?.isCurrent == false) {
      return false;
    }
    final router = GoRouter.maybeOf(context);
    if (router == null) return false;
    final safe = id == null ? null : validAiConversationLinkId(id);
    if (id != null && safe == null) return false;
    final path = widget.knowledge ? '/ai/knowledge' : '/ai/writing';
    final top = router.routerDelegate.currentConfiguration.lastOrNull;
    final pending = router.routeInformationProvider.value.uri;
    // On native pushes the reported URI can still be the page below this one.
    // 兼容命令式 push 栈顶路由与声明式 URI，避免重复导航到相同的 conversation 参数。
    final linked =
        (pending.path == path
            ? pending.queryParametersAll['conversation']
            : null) ??
        (top is ImperativeRouteMatch
            ? top.matches.uri.queryParametersAll['conversation']
            : null);
    if (safe == null
        ? linked == null
        : linked?.length == 1 && linked?.first == safe) {
      return false;
    }
    final location = Uri(
      path: path,
      queryParameters: safe == null ? null : {'conversation': safe},
    );
    // 若同步的是当前页持有的会话 ID，提前告知外层路由壳此次变更属于本地同步。
    if (id == _conversation) widget.onCurrentConversationLink?.call(safe);
    Router.neglect(context, () {
      if (top is ImperativeRouteMatch) {
        unawaited(router.replace<void>(location.toString()));
      } else {
        router.go(location.toString());
      }
    });
    return true;
  }

  /// 根据会话 ID 恢复远端会话元数据与最新消息，并校验会话 `purpose` 与当前页面模式一致。
  Future<void> _restoreConversation(String id) async {
    if (!_active || _busy) return;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final record = await ref.read(aiWritingApiProvider).readConversation(id);
      if (!_active) return;
      if (record.id != id ||
          record.purpose != (widget.knowledge ? 'knowledge' : 'writing')) {
        setState(() => _notice = 'ai.writing.conversation_missing');
        return;
      }
      final recent = await _readRecent(id);
      if (!_active) return;
      _input.clear();
      _search.clear();
      setState(() {
        _conversation = id;
        _knowledgeScope = record.knowledgeScope;
        if (_scopeGroupId != record.groupId) _scopeGroupName = null;
        _scopeGroupId = record.groupId;
        _titleDraft = '';
        _messages = recent.messages;
        _oldestPageComplete = recent.messages.length < 50;
        _forwardOnly = recent.forwardOnly;
        _needsRefresh = false;
        _savedReplyPending = false;
      });
    } catch (error) {
      if (!_forgetMissing(id, error) && _active) {
        setState(() => _notice = 'ai.writing.history_failed');
      }
    } finally {
      if (_active) setState(() => _busy = false);
    }
  }

  /// 在新建会话前弹出标题编辑对话框（最长限制 200 字符），用于创建会话时一并提交自定义标题。
  Future<void> _editTitle() async {
    if (!_active || _busy || _conversation != null) return;
    final l10n = AppLocalizations.of(context);
    var draft = _titleDraft;
    final result = await _showScopedDialog<String>(
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, update) => AlertDialog(
          title: Text(l10n.t('ai.writing.conversation_title')),
          content: TextFormField(
            key: const Key('ai-conversation-title-input'),
            initialValue: draft,
            onChanged: (value) => update(() => draft = value),
            decoration: InputDecoration(
              errorText: draft.trim().length > 200
                  ? l10n.t('ai.writing.conversation_title_too_long')
                  : null,
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              onPressed: draft.trim().length > 200
                  ? null
                  : () => Navigator.of(dialogContext).pop(draft.trim()),
              child: Text(l10n.t('common.save')),
            ),
          ],
        ),
      ),
    );
    if (_active && result != null && _conversation == null && !_busy) {
      setState(() => _titleDraft = result);
    }
  }

  /// 根据当前页面模式与写作模式拼装实际发送给后端的消息文本。
  /// 写作助手处于非纯起草模式时，自动在用户输入前附加本地化模式指令。
  String _outgoingContent(String text, AppLocalizations l10n) {
    final draft = text.trim();
    if (draft.isEmpty ||
        widget.knowledge ||
        _writingMode == _WritingMode.draft) {
      return draft;
    }
    final instruction = l10n.t('ai.writing.instruction.${_writingMode.name}');
    return '$instruction\n\n$draft';
  }

  /// 执行完整的“发送用户消息 -> 刷新对齐序号 -> 流式生成回复 -> 权威回读”闭环。
  Future<void> _send() async {
    final draft = _input.text.trim();
    if (!_active ||
        _busy ||
        _needsRefresh ||
        !_scopeReady ||
        draft.isEmpty ||
        !_generationEnabled(ref.read(aiAvailabilityProvider))) {
      return;
    }
    final content = _outgoingContent(draft, AppLocalizations.of(context));
    if (utf8.encode(content).length > _messageMaxBytes) {
      setState(() => _notice = 'ai.writing.too_long');
      return;
    }
    // 知识问答模式要求先提供并校验通过检索关键词。
    final phrase = widget.knowledge ? _validatedSearch() : null;
    if (widget.knowledge && phrase == null) return;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final api = ref.read(aiWritingApiProvider);
      final title = _titleDraft.isEmpty ? null : _titleDraft;
      final existing = _conversation;
      // 尚未建立会话时惰性创建，并立即同步会话 ID 到地址栏。
      final id =
          existing ??
          await (widget.knowledge
              ? api.createKnowledgeConversation(
                  title: title,
                  knowledgeScope: _knowledgeScope,
                  groupId: _scopeGroupId,
                )
              : api.createConversation(title: title));
      if (!_active) return;
      _conversation = id;
      _titleDraft = '';
      if (existing == null) _updateLocation(id);
      final int sequence;
      try {
        sequence = await api.appendMessage(id, content);
      } catch (error) {
        // 追加请求结果未知（如网络超时），标记需刷新避免重复写入同一条用户消息。
        if (!_forgetMissing(id, error) && _active) {
          setState(() {
            _needsRefresh = true;
            _notice = 'ai.writing.append_unknown';
          });
        }
        return;
      }
      if (!_active) return;
      _input.clear();
      await _refresh();
      if (!_active) return;
      // 发起生成前核对最新一条消息是否仍为本次追加的用户消息，防多端并发写冲突。
      if (!_matchesLatestUser(sequence)) {
        setState(() => _notice = 'ai.writing.sequence_conflict');
        return;
      }
      if (!await _generate(api, id, phrase, sequence)) return;
      if (!_active) return;
      await _refresh();
    } catch (error) {
      if (!_forgetMissing(_conversation, error, submitted: draft) && _active) {
        setState(() {
          _needsRefresh = _conversation != null;
          _notice = _savedReplyPending
              ? 'ai.writing.reply_saved'
              : 'ai.writing.failed';
        });
      }
    } finally {
      if (_active) setState(() => _busy = false);
    }
  }

  /// 与服务端同步对账当前会话最新消息；当 `generate` 为 `true` 且末尾仍为预期的未回复用户消息时补发生成。
  Future<void> _reconcile({bool generate = false}) async {
    final id = _conversation;
    if (!_active || _busy || id == null) return;
    if (generate &&
        (_savedReplyPending ||
            !_generationEnabled(ref.read(aiAvailabilityProvider)))) {
      return;
    }
    final phrase = generate && widget.knowledge ? _validatedSearch() : null;
    if (generate && widget.knowledge && phrase == null) return;
    final last = _messages.lastOrNull;
    final expected = last?.role == 'user' ? last?.sequence : null;
    setState(() {
      _busy = true;
      _notice = null;
      // 知识问答纯刷新（重新核查来源）时先清空旧消息，避免短暂残留已失效引用。
      if (!generate && widget.knowledge) _messages = [];
    });
    try {
      await _refresh();
      if (!_active) return;
      if (generate && expected != null) {
        if (!_matchesLatestUser(expected)) {
          setState(() => _notice = 'ai.writing.sequence_conflict');
          return;
        }
        if (!await _generate(
          ref.read(aiWritingApiProvider),
          id,
          phrase,
          expected,
        )) {
          return;
        }
        if (!_active) return;
        await _refresh();
      }
    } catch (error) {
      if (!_forgetMissing(id, error) && _active) {
        setState(() {
          _needsRefresh = true;
          _notice = _savedReplyPending
              ? 'ai.writing.reply_saved'
              : !generate && widget.knowledge
              ? 'ai.writing.history_failed'
              : 'ai.writing.failed';
        });
      }
    } finally {
      if (_active) setState(() => _busy = false);
    }
  }

  /// 严格校验并归一化知识问答检索短语：
  /// 拒绝孤立 UTF-16 代理项、剥离首尾各类 Unicode 空白字符，并限制非空、UTF-8 不超 256 字节且无控制字符。
  String? _validatedSearch() {
    final raw = _search.text;
    final units = raw.codeUnits;
    // 扫描 UTF-16 码元序列，校验高低代理项必须成对出现，避免向后端发送非法 Unicode。
    for (var i = 0; i < units.length; i++) {
      final n = units[i];
      if (n >= 0xd800 && n <= 0xdbff) {
        if (i + 1 >= units.length ||
            units[i + 1] < 0xdc00 ||
            units[i + 1] > 0xdfff) {
          setState(() => _notice = 'ai.knowledge.search_invalid');
          return null;
        }
        i++;
      } else if (n >= 0xdc00 && n <= 0xdfff) {
        setState(() => _notice = 'ai.knowledge.search_invalid');
        return null;
      }
    }
    const spaces =
        r'[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]';
    final phrase = raw
        .replaceFirst(RegExp('^$spaces+'), '')
        .replaceFirst(RegExp('$spaces+\$'), '');
    if (phrase.isEmpty ||
        utf8.encode(phrase).length > 256 ||
        RegExp(r'[\x00-\x1f\x7f]').hasMatch(phrase)) {
      setState(() => _notice = 'ai.knowledge.search_invalid');
      return null;
    }
    return phrase;
  }

  /// 检查本地最新消息是否为预期序号的用户消息，用于拦截并发写入引起的序列错位。
  bool _matchesLatestUser(int sequence) {
    final last = _messages.lastOrNull;
    return last?.role == 'user' && last?.sequence == sequence;
  }

  /// 执行 SSE 流式回复生成并实时更新 `_preview`；返回 `true` 表示服务端已成功落库等待回读。
  /// 内部分流处理显式技能透传、用户主动停止、409 序号冲突、配额限流与知识证据不足四类场景。
  Future<bool> _generate(
    AiWritingApi api,
    String id,
    String? phrase,
    int sequence,
  ) async {
    final generation = CancelToken();
    setState(() {
      _generation = generation;
      _preview = '';
    });
    void preview(String text) {
      if (_active && !generation.isCancelled) {
        setState(() => _preview += text);
      }
    }

    try {
      var hasEvidence = true;
      final availability = ref.read(aiAvailabilityProvider);
      final skill = availability
          .asData
          ?.value
          .skills[widget.knowledge ? 'knowledge' : 'writing'];
      // 仅当用户勾选且服务端对应技能处于开启并支持显式指定时，才下发 selectSkill 标记。
      final selectSkill =
          _explicitSkill &&
          _generationEnabled(availability) &&
          skill?.explicitSelection == true &&
          skill?.enabled == true;
      if (!widget.knowledge) {
        await api.generate(
          id,
          cancelToken: generation,
          selectSkill: selectSkill,
          expectedSequence: sequence,
          onDelta: preview,
        );
      } else {
        hasEvidence = await api.generateKnowledge(
          id,
          searchPhrase: phrase,
          cancelToken: generation,
          selectSkill: selectSkill,
          expectedSequence: sequence,
          onDelta: preview,
        );
      }
      if (generation.isCancelled) throw generation.cancelError!;
      if (!_active) return false;
      if (!hasEvidence) {
        setState(() => _notice = 'ai.knowledge.insufficient');
        return false;
      }
      // 标记服务端回复已落库，若后续 `_refresh()` 失败可据此提示用户仅刷新而不重复生成。
      _savedReplyPending = true;
      return true;
    } catch (error) {
      // 用户主动点击“停止”取消流式生成时标记需刷新以同步可能已落库的部分结果。
      if (generation.isCancelled) {
        if (_active) {
          setState(() {
            _needsRefresh = true;
            _notice = 'ai.writing.stopped';
          });
        }
        return false;
      }
      // 服务端检测到消息序号冲突（HTTP 409）时强制用户先刷新再决定后续操作。
      if (error is ApiException && error.statusCode == 409) {
        if (_active) {
          setState(() {
            _needsRefresh = true;
            _notice = 'ai.writing.sequence_conflict';
          });
        }
        return false;
      }
      final retry = aiQuotaRetry(error);
      if (retry == null) {
        if (_active) setState(() => _needsRefresh = true);
        rethrow;
      }
      if (_active) {
        setState(() {
          _quotaRetry = retry;
          _notice = 'quota';
        });
      }
      return false;
    } finally {
      if (_active) {
        setState(() {
          _generation = null;
          _preview = '';
        });
      }
    }
  }

  /// 二次确认后删除当前远端会话，清空本地消息与地址栏会话参数；异常时标记需刷新。
  Future<void> _delete() async {
    final id = _conversation;
    if (!_active || _busy || id == null) return;
    final l10n = AppLocalizations.of(context);
    final confirmed = await _showScopedDialog<bool>(
      builder: (context) => AlertDialog(
        title: Text(l10n.t('ai.writing.delete_title')),
        content: Text(l10n.t('ai.writing.delete_prompt')),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(l10n.t('ai.writing.cancel')),
          ),
          TextButton(
            key: const Key('ai-writing-confirm-delete'),
            onPressed: () => Navigator.pop(context, true),
            child: Text(l10n.t('ai.writing.delete')),
          ),
        ],
      ),
    );
    if (!_active || confirmed != true) return;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      await ref.read(aiWritingApiProvider).deleteConversation(id);
      if (!_active) return;
      _input.clear();
      _search.clear();
      setState(() {
        _conversation = null;
        _messages = [];
        _needsRefresh = false;
        _savedReplyPending = false;
      });
      _updateLocation(null);
    } catch (error) {
      if (!_forgetMissing(id, error) && _active) {
        setState(() {
          _needsRefresh = true;
          _notice = 'ai.writing.delete_unknown';
        });
      }
    } finally {
      if (_active) setState(() => _busy = false);
    }
  }

  /// 构建知识作用域分段切换器中的单个胶囊选项；切换至小组作用域时立即弹出小组选择器。
  Widget _buildKnowledgeScopeOption(AiKnowledgeScope scope) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final selected = scope == _knowledgeScope;
    final radius = BorderRadius.circular(AppRadius.pill);
    final control = Semantics(
      button: true,
      selected: selected,
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          borderRadius: radius,
          onTap: _busy
              ? null
              : () {
                  if (selected) return;
                  _setKnowledgeScope(scope);
                  if (scope == AiKnowledgeScope.group) {
                    unawaited(_chooseKnowledgeGroup());
                  }
                },
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
            child: Text(
              l10n.t('ai.knowledge.scope.${scope.name}'),
              style: theme.textTheme.labelMedium?.copyWith(
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected
                    ? theme.colorScheme.onSurface
                    : theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
        ),
      ),
    );
    if (!selected) return control;
    return LiquidGlassSurface(
      preset: LiquidGlassPreset.pillIndicator,
      borderRadius: radius,
      blurEnabled: false,
      child: control,
    );
  }

  /// 构建底部输入岛内的扩展选项栏：写作模式下拉选择与显式技能过滤开关。
  Widget _buildComposerOptions({
    required bool showExplicitSkill,
    required bool canGenerate,
  }) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);

    String modeLabel(_WritingMode mode) =>
        l10n.t('ai.writing.mode.${mode.name}');

    return Wrap(
      spacing: AppGap.sm,
      runSpacing: AppGap.xs,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (!widget.knowledge)
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 164),
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: social.surfaceSubtle,
                borderRadius: BorderRadius.circular(AppRadius.pill),
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 6,
                ),
                child: Semantics(
                  label: l10n.t('ai.writing.mode_label'),
                  child: DropdownButton<_WritingMode>(
                    key: const Key('ai-writing-mode'),
                    value: _writingMode,
                    isDense: true,
                    isExpanded: false,
                    menuWidth: 224,
                    underline: const SizedBox.shrink(),
                    style: theme.textTheme.labelLarge?.copyWith(
                      color: theme.colorScheme.onSurface,
                      decoration: TextDecoration.none,
                    ),
                    selectedItemBuilder: (_) => [
                      for (final mode in _WritingMode.values)
                        if (mode == _writingMode)
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 116),
                            child: Text(
                              modeLabel(mode),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          )
                        else
                          const SizedBox.shrink(),
                    ],
                    items: [
                      for (final mode in _WritingMode.values)
                        DropdownMenuItem(
                          value: mode,
                          child: Text(modeLabel(mode)),
                        ),
                    ],
                    onChanged: _busy
                        ? null
                        : (mode) {
                            if (!_active || _busy || mode == null) return;
                            setState(() => _writingMode = mode);
                          },
                  ),
                ),
              ),
            ),
          ),
        if (showExplicitSkill)
          FilterChip(
            key: const Key('ai-writing-explicit-skill'),
            shape: const StadiumBorder(),
            side: BorderSide.none,
            backgroundColor: social.surfaceSubtle,
            selectedColor: social.primarySoft,
            showCheckmark: false,
            avatar: Icon(
              _explicitSkill ? Icons.check_box : Icons.check_box_outline_blank,
              size: 16,
            ),
            label: Text(
              l10n.t('ai.availability.select_explicitly'),
              overflow: TextOverflow.ellipsis,
            ),
            onSelected: !_busy && canGenerate
                ? (selected) => setState(() => _explicitSkill = selected)
                : null,
            selected: _explicitSkill,
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);
    final topInset = kToolbarHeight + MediaQuery.paddingOf(context).top;
    // 监听 AI 写作 API Provider 实例替换（如切号或环境切换），触发会话过期熔断。
    ref.listen(aiWritingApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    if (_expired) {
      return Scaffold(
        extendBodyBehindAppBar: true,
        backgroundColor: social.surfaceBase,
        appBar: const LiquidGlassAppBar(leading: SafeBackButton()),
        body: Center(child: Text(l10n.t('visibility.sessionChanged'))),
      );
    }
    // 汇总当前模式（写作/知识问答）的功能开关、推理后端可用状态及技能元数据。
    final availability = ref.watch(aiAvailabilityProvider);
    final flags = availability.isLoading || availability.hasError
        ? null
        : availability.asData?.value;
    final skill = flags?.skills[widget.knowledge ? 'knowledge' : 'writing'];
    final modelConfigRevision = flags?.modelConfigRevision;
    final canGenerate = _generationEnabled(availability);
    final availabilityState = availability.isLoading
        ? 'loading'
        : availability.hasError || availability.asData == null
        ? 'unknown'
        : canGenerate
        ? 'enabled'
        : (widget.knowledge
                  ? availability.asData?.value.knowledge
                  : availability.asData?.value.writing) ==
              true
        ? 'unconfigured'
        : 'disabled';
    // 仅当末尾停留在用户消息且不存在待回读回复时，允许直接重发生成。
    final canRetry =
        !_savedReplyPending &&
        _messages.isNotEmpty &&
        _messages.last.role == 'user';
    final citationStyle = TextButton.styleFrom(
      backgroundColor: theme.colorScheme.secondaryContainer.withValues(
        alpha: 0.7,
      ),
      foregroundColor: theme.colorScheme.onSecondaryContainer,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      minimumSize: Size.zero,
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      shape: const StadiumBorder(),
      textStyle: theme.textTheme.labelMedium,
    );
    final loadingHistory = _busy && _messages.isEmpty && widget.initialConversationId != null;
    return Scaffold(
      extendBodyBehindAppBar: true,
      backgroundColor: social.surfaceBase,
      appBar: LiquidGlassAppBar(
        leading: const SafeBackButton(),
        title: Text(
          l10n.t(widget.knowledge ? 'ai.knowledge.title' : 'ai.writing.title'),
        ),
        actions: [
          if (_conversation == null)
            IconButton(
              key: const Key('ai-conversation-title'),
              tooltip: l10n.t('ai.writing.conversation_title'),
              onPressed: _busy ? null : _editTitle,
              icon: Icon(
                _titleDraft.isEmpty ? Icons.label_outline : Icons.label,
              ),
            ),
          IconButton(
            key: const Key('ai-writing-history'),
            tooltip: l10n.t('ai.writing.history'),
            onPressed: _busy || !_scopeReady ? null : _openHistory,
            icon: const Icon(Icons.history),
          ),
          if (_conversation != null || widget.initialConversationId != null)
            IconButton(
              key: const Key('ai-writing-new'),
              tooltip: l10n.t('ai.writing.new'),
              onPressed: _busy
                  ? null
                  : () {
                      _input.clear();
                      _search.clear();
                      setState(() {
                        _conversation = null;
                        _titleDraft = '';
                        _messages = [];
                        _needsRefresh = false;
                        _savedReplyPending = false;
                        _notice = null;
                      });
                      _updateLocation(null);
                    },
              icon: const Icon(Icons.add_comment_outlined),
            ),
          if (_conversation != null)
            IconButton(
              key: const Key('ai-writing-delete'),
              tooltip: l10n.t('ai.writing.delete'),
              onPressed: _busy ? null : _delete,
              icon: const Icon(Icons.delete_outline),
            ),
        ],
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720),
          child: Stack(
            fit: StackFit.expand,
            children: [
              // 底层对话主视口：支持历史加载骨架屏、空态及倒序消息气泡列表（按动态测量的上下浮层高度留白）。
              SkeletonCrossFade(loading: loadingHistory, child: loadingHistory
                  ? LoadingView(layout: SkeletonLayout.conversation,
                      top: topInset + _topControlsHeight, bottom: _composerHeight + 8)
                  : _messages.isEmpty
                  ? Padding(
                      padding: EdgeInsets.only(
                        top: topInset + _topControlsHeight,
                        bottom: _composerHeight,
                      ),
                      child: LayoutBuilder(
                        builder: (context, constraints) {
                          final emptyMessage = l10n.t(
                            widget.knowledge
                                ? 'ai.knowledge.empty'
                                : 'ai.writing.empty',
                          );
                          if (constraints.maxHeight < 180) {
                            return Center(
                              child: SingleChildScrollView(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 16,
                                  vertical: 8,
                                ),
                                child: Text(
                                  emptyMessage,
                                  textAlign: TextAlign.center,
                                  style: theme.textTheme.bodyMedium?.copyWith(
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                            );
                          }
                          return Center(
                            child: SingleChildScrollView(
                              child: EmptyView(message: emptyMessage),
                            ),
                          );
                        },
                      ),
                    )
                  : ListView.builder(
                      reverse: true,
                      padding: EdgeInsets.fromLTRB(
                        16,
                        topInset + _topControlsHeight,
                        16,
                        _composerHeight + 8,
                      ),
                      itemCount: _messages.length + (_hasOlderMessages ? 1 : 0),
                      itemBuilder: (context, index) {
                        if (index == _messages.length) {
                          return TextButton(
                            onPressed: _busy || _savedReplyPending
                                ? null
                                : _loadOlderMessages,
                            child: Text(l10n.t('chat.dm.load_older')),
                          );
                        }
                        final message = _messages[_messages.length - 1 - index];
                        final isUser = message.role == 'user';
                        return Align(
                          alignment: isUser
                              ? Alignment.centerRight
                              : Alignment.centerLeft,
                          child: ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 560),
                            child: Container(
                              margin: const EdgeInsets.symmetric(vertical: 6),
                              padding: const EdgeInsets.fromLTRB(
                                16,
                                12,
                                16,
                                12,
                              ),
                              decoration: BoxDecoration(
                                color: isUser
                                    ? theme.colorScheme.primaryContainer
                                    : theme.colorScheme.surfaceContainerLow,
                                borderRadius: BorderRadius.only(
                                  topLeft: const Radius.circular(
                                    AppRadius.tile,
                                  ),
                                  topRight: const Radius.circular(
                                    AppRadius.tile,
                                  ),
                                  bottomLeft: Radius.circular(
                                    isUser ? AppRadius.tile : 6,
                                  ),
                                  bottomRight: Radius.circular(
                                    isUser ? 6 : AppRadius.tile,
                                  ),
                                ),
                              ),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  SelectableText(
                                    message.content,
                                    style: theme.textTheme.bodyLarge?.copyWith(
                                      height: 1.6,
                                    ),
                                  ),
                                  // 助手非空回复操作栏：剪贴板复制动效按钮与（写作模式下 <=280 字）一键应用为帖子按钮。
                                  if (message.role == 'assistant' &&
                                      message.content.trim().isNotEmpty) ...[
                                    const SizedBox(height: AppGap.sm),
                                    Wrap(
                                      spacing: 8,
                                      runSpacing: 6,
                                      crossAxisAlignment:
                                          WrapCrossAlignment.center,
                                      children: [
                                        FilledButton.tonal(
                                          style: FilledButton.styleFrom(
                                            visualDensity:
                                                VisualDensity.compact,
                                          ),
                                          onPressed: () => _copyReply(
                                            message.id,
                                            message.content,
                                          ),
                                          child: Builder(
                                            builder: (context) {
                                              final copied =
                                                  _copiedMessageId ==
                                                  message.id;
                                              final dur = AppMotion.resolve(
                                                context,
                                                AppMotion.fast,
                                              );
                                              return Stack(
                                                alignment: Alignment.center,
                                                children: [
                                                  AnimatedOpacity(
                                                    opacity: copied ? 0 : 1,
                                                    duration: dur,
                                                    child: Text(
                                                      l10n.t(
                                                        'ai.writing.copy_reply',
                                                      ),
                                                    ),
                                                  ),
                                                  AnimatedOpacity(
                                                    opacity: copied ? 1 : 0,
                                                    duration: dur,
                                                    child: Row(
                                                      mainAxisSize:
                                                          MainAxisSize.min,
                                                      children: [
                                                        const Icon(
                                                          Icons.check_rounded,
                                                          size: 16,
                                                          color: Color(
                                                            0xFF10B981,
                                                          ),
                                                        ),
                                                        const SizedBox(
                                                          width: 4,
                                                        ),
                                                        Text(
                                                          l10n.t(
                                                            'ai.writing.reply_copied',
                                                          ),
                                                        ),
                                                      ],
                                                    ),
                                                  ),
                                                ],
                                              );
                                            },
                                          ),
                                        ),
                                        if (!widget.knowledge &&
                                            message.content.length <= 280)
                                          FilledButton.tonal(
                                            style: FilledButton.styleFrom(
                                              visualDensity:
                                                  VisualDensity.compact,
                                            ),
                                            onPressed: () =>
                                                _useAsPost(message.content),
                                            child: Text(
                                              l10n.t(
                                                widget.composerDraft == null
                                                    ? 'ai.writing.use_as_post'
                                                    : 'ai.writing.apply_to_composer',
                                              ),
                                            ),
                                          ),
                                        if (!widget.knowledge &&
                                            message.content.length > 280)
                                          Text(
                                            l10n.t('ai.writing.post_too_long'),
                                            style: theme.textTheme.bodySmall,
                                          ),
                                      ],
                                    ),
                                  ],
                                  if (message.modelVersion case final version?)
                                    Text(
                                      '${l10n.t('ai.modelVersion')} · $version',
                                      style: theme.textTheme.bodySmall,
                                    ),
                                  if (message.configRevision
                                      case final revision?)
                                    Text(
                                      l10n
                                          .t('ai.replyConfigRevision')
                                          .replaceAll(
                                            '{revision}',
                                            '$revision',
                                          ),
                                      style: theme.textTheme.bodySmall,
                                    ),
                                  // 知识问答证据来源标签区：按条款、小组帖/评论、公开帖/评论分流渲染对应跳转入口。
                                  if (message.citations.isNotEmpty) ...[
                                    const SizedBox(height: 8),
                                    Text(
                                      l10n.t('ai.knowledge.sources'),
                                      style: theme.textTheme.labelSmall,
                                    ),
                                    const SizedBox(height: 6),
                                    Wrap(
                                      spacing: 6,
                                      runSpacing: 6,
                                      children: [
                                        for (final source in message.citations)
                                          if (source.kind == 'terms')
                                            _termsCitation(source, l10n)
                                          else if (source.kind ==
                                                  'group_post' ||
                                              source.kind == 'group_comment')
                                            TextButton(
                                              style: citationStyle,
                                              onPressed: _busy
                                                  ? null
                                                  : () => _openGroupCitation(
                                                      source,
                                                    ),
                                              child: Text(
                                                '${l10n.t('ai.knowledge.${source.kind}')} #${source.id}',
                                              ),
                                            )
                                          else if (source.kind == 'post' ||
                                              source.postId != null)
                                            TextButton(
                                              style: citationStyle,
                                              onPressed: () => context.push(
                                                '/posts/${source.postId ?? source.id}${source.kind == 'comment' ? '?comment=${source.id}' : ''}',
                                              ),
                                              child: Text(
                                                '${l10n.t(source.kind == 'post' ? 'ai.knowledge.post' : 'ai.knowledge.comment')} #${source.id}',
                                              ),
                                            )
                                          else
                                            PillTag(
                                              label:
                                                  '${l10n.t('ai.knowledge.comment')} #${source.id}',
                                            ),
                                      ],
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                        );
                      },
                    )),
              // 顶部动态测量浮层：承载来源提示、知识作用域选择器以及 AI 可用性与技能元数据卡片。
              Align(
                alignment: Alignment.topCenter,
                child: Padding(
                  padding: EdgeInsets.only(top: topInset),
                  child: measureGlassOverlay(
                    Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (widget.composerDraft != null)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 16),
                            child: Text(l10n.t('ai.writing.composer_source')),
                          ),
                        if (widget.initialDiscussion != null &&
                            _conversation == null &&
                            _input.text.isNotEmpty &&
                            _writingMode == _WritingMode.summary)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 16),
                            child: Text(
                              l10n.t('ai.writing.discussion_prefilled'),
                            ),
                          ),
                        if (widget.knowledge)
                          Padding(
                            padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
                            child: LiquidGlassSurface(
                              preset: LiquidGlassPreset.stickyHeader,
                              borderRadius: BorderRadius.circular(
                                AppRadius.tile,
                              ),
                              padding: const EdgeInsets.all(8),
                              child: Wrap(
                                spacing: 10,
                                runSpacing: 8,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: [
                                  Semantics(
                                    label: l10n.t('ai.knowledge.scope.label'),
                                    child: Container(
                                      padding: const EdgeInsets.all(4),
                                      decoration: BoxDecoration(
                                        color: social.surfaceSubtle,
                                        borderRadius: BorderRadius.circular(
                                          AppRadius.pill,
                                        ),
                                      ),
                                      child: SingleChildScrollView(
                                        scrollDirection: Axis.horizontal,
                                        child: Row(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            for (final scope
                                                in AiKnowledgeScope.values)
                                              _buildKnowledgeScopeOption(scope),
                                          ],
                                        ),
                                      ),
                                    ),
                                  ),
                                  if (_knowledgeScope == AiKnowledgeScope.group)
                                    FilledButton.tonal(
                                      onPressed: _busy
                                          ? null
                                          : _chooseKnowledgeGroup,
                                      style: FilledButton.styleFrom(
                                        backgroundColor: social.primarySoft,
                                        foregroundColor:
                                            theme.colorScheme.primary,
                                        shape: const StadiumBorder(),
                                      ),
                                      child: Text(
                                        _scopeGroupName ??
                                            (_scopeGroupId == null
                                                ? l10n.t(
                                                    'ai.knowledge.scope.choose_group',
                                                  )
                                                : '#$_scopeGroupId'),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ),
                        Padding(
                          padding: const EdgeInsets.fromLTRB(12, 4, 12, 4),
                          child: SizedBox(
                            width: double.infinity,
                            child: SurfaceCard(
                              padding: const EdgeInsets.all(14),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    l10n.t(
                                      widget.knowledge
                                          ? 'ai.knowledge.description'
                                          : 'ai.writing.description',
                                    ),
                                    style: theme.textTheme.bodySmall?.copyWith(
                                      color: theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                  const SizedBox(height: AppGap.sm),
                                  Wrap(
                                    spacing: 8,
                                    runSpacing: 4,
                                    crossAxisAlignment:
                                        WrapCrossAlignment.center,
                                    children: [
                                      Semantics(
                                        liveRegion: true,
                                        child: Text(
                                          l10n.t(
                                            'ai.availability.$availabilityState',
                                          ),
                                        ),
                                      ),
                                      TextButton(
                                        key: const Key(
                                          'ai-availability-refresh',
                                        ),
                                        style: TextButton.styleFrom(
                                          visualDensity: VisualDensity.compact,
                                          tapTargetSize:
                                              MaterialTapTargetSize.shrinkWrap,
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 4,
                                          ),
                                          minimumSize: Size.zero,
                                        ),
                                        onPressed:
                                            _busy || availability.isLoading
                                            ? null
                                            : () {
                                                setState(
                                                  () => _explicitSkill = false,
                                                );
                                                ref.invalidate(
                                                  aiAvailabilityProvider,
                                                );
                                              },
                                        child: Text(
                                          l10n.t('ai.availability.refresh'),
                                        ),
                                      ),
                                    ],
                                  ),
                                  if (skill != null ||
                                      modelConfigRevision != null) ...[
                                    const SizedBox(height: AppGap.sm),
                                    AiSkillMetadata(
                                      skill: skill,
                                      modelConfigRevision: modelConfigRevision,
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                    (height) {
                      if (_topControlsHeight != height) {
                        setState(() => _topControlsHeight = height);
                      }
                    },
                  ),
                ),
              ),
              // 底部动态测量浮层：依次排列状态提示条、刷新/重试/停止操作栏、SSE 流式预览区与液态玻璃输入岛。
              Align(
                alignment: Alignment.bottomCenter,
                child: measureGlassOverlay(
                  SafeArea(
                    top: false,
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (_notice != null)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 16),
                            child: Text(
                              _notice == 'quota'
                                  ? aiQuotaNotice(l10n, _quotaRetry)
                                  : l10n.t(_notice!),
                              style: TextStyle(
                                color:
                                    _notice == 'ai.knowledge.insufficient' ||
                                        _notice == 'ai.writing.stopped'
                                    ? theme.colorScheme.onSurfaceVariant
                                    : theme.colorScheme.error,
                              ),
                            ),
                          ),
                        if (_needsRefresh ||
                            (widget.knowledge && _conversation != null) ||
                            canRetry ||
                            _generation != null)
                          Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 16,
                              vertical: 4,
                            ),
                            child: Wrap(
                              spacing: 8,
                              alignment: WrapAlignment.center,
                              children: [
                                if (_needsRefresh ||
                                    (widget.knowledge && _conversation != null))
                                  TextButton(
                                    key: const Key('ai-writing-refresh'),
                                    onPressed: _busy
                                        ? null
                                        : () => _reconcile(),
                                    child: Text(
                                      l10n.t(
                                        widget.knowledge
                                            ? 'ai.knowledge.recheck_sources'
                                            : 'ai.writing.refresh',
                                      ),
                                    ),
                                  ),
                                if (canRetry)
                                  TextButton(
                                    key: const Key('ai-writing-retry'),
                                    onPressed: _busy || !canGenerate
                                        ? null
                                        : () => _reconcile(generate: true),
                                    child: Text(l10n.t('ai.writing.retry')),
                                  ),
                                if (_generation != null)
                                  TextButton(
                                    key: const Key('ai-writing-stop'),
                                    onPressed: () => _generation?.cancel(),
                                    child: Text(l10n.t('ai.writing.stop')),
                                  ),
                              ],
                            ),
                          ),
                        if (_generation != null && _preview.isNotEmpty)
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxHeight: 160),
                            child: SingleChildScrollView(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 16,
                              ),
                              child: Text(_preview),
                            ),
                          ),
                        Padding(
                          padding: const EdgeInsets.fromLTRB(12, 6, 12, 12),
                          child: LiquidGlassSurface(
                            preset: LiquidGlassPreset.floatingIsland,
                            borderRadius: BorderRadius.circular(
                              AppRadius.canvas,
                            ),
                            padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                if (widget.knowledge) ...[
                                  TextField(
                                    key: const Key('ai-knowledge-search'),
                                    controller: _search,
                                    enabled: !_busy,
                                    decoration: InputDecoration(
                                      labelText: l10n.t(
                                        'ai.knowledge.search_label',
                                      ),
                                      hintText: l10n.t(
                                        'ai.knowledge.search_placeholder',
                                      ),
                                      helperText: l10n.t(
                                        'ai.knowledge.search_hint',
                                      ),
                                      isDense: true,
                                      contentPadding:
                                          const EdgeInsets.symmetric(
                                            horizontal: 12,
                                            vertical: 8,
                                          ),
                                      filled: true,
                                      fillColor: social.surfaceSubtle,
                                      border: OutlineInputBorder(
                                        borderRadius: BorderRadius.circular(14),
                                        borderSide: BorderSide.none,
                                      ),
                                      enabledBorder: OutlineInputBorder(
                                        borderRadius: BorderRadius.circular(14),
                                        borderSide: BorderSide.none,
                                      ),
                                      focusedBorder: OutlineInputBorder(
                                        borderRadius: BorderRadius.circular(14),
                                        borderSide: BorderSide.none,
                                      ),
                                    ),
                                  ),
                                  const SizedBox(height: 6),
                                ],
                                ValueListenableBuilder<TextEditingValue>(
                                  valueListenable: _input,
                                  builder: (context, input, _) {
                                    final bytes = utf8
                                        .encode(
                                          _outgoingContent(input.text, l10n),
                                        )
                                        .length;
                                    final tooLong = bytes > _messageMaxBytes;
                                    return Row(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.end,
                                      children: [
                                        Expanded(
                                          child: TextField(
                                            key: const Key('ai-writing-input'),
                                            controller: _input,
                                            enabled: !_busy,
                                            minLines: 1,
                                            maxLines: 5,
                                            decoration: InputDecoration(
                                              filled: false,
                                              border: InputBorder.none,
                                              enabledBorder: InputBorder.none,
                                              focusedBorder: InputBorder.none,
                                              disabledBorder: InputBorder.none,
                                              hintText: l10n.t(
                                                widget.knowledge
                                                    ? 'ai.knowledge.placeholder'
                                                    : _writingMode ==
                                                          _WritingMode.draft
                                                    ? 'ai.writing.placeholder'
                                                    : 'ai.writing.source_placeholder',
                                              ),
                                              counterText:
                                                  '$bytes / $_messageMaxBytes ${l10n.t('ai.writing.bytes')}',
                                              counterStyle: tooLong
                                                  ? TextStyle(
                                                      color: Theme.of(
                                                        context,
                                                      ).colorScheme.error,
                                                    )
                                                  : null,
                                            ),
                                          ),
                                        ),
                                        const SizedBox(width: 8),
                                        IconButton.filled(
                                          key: const Key('ai-writing-send'),
                                          onPressed:
                                              _busy ||
                                                  _needsRefresh ||
                                                  !_scopeReady ||
                                                  !canGenerate ||
                                                  input.text.trim().isEmpty ||
                                                  tooLong
                                              ? null
                                              : _send,
                                          tooltip: l10n.t('ai.writing.send'),
                                          icon: _busy
                                              ? const SizedBox(
                                                  width: 20,
                                                  height: 20,
                                                  child:
                                                      CircularProgressIndicator(
                                                        strokeWidth: 2,
                                                      ),
                                                )
                                              : const Icon(
                                                  Icons.send_rounded,
                                                  size: 19,
                                                ),
                                        ),
                                      ],
                                    );
                                  },
                                ),
                                if (!widget.knowledge ||
                                    (skill?.explicitSelection == true &&
                                        skill?.enabled == true)) ...[
                                  const SizedBox(height: AppGap.sm),
                                  _buildComposerOptions(
                                    showExplicitSkill:
                                        skill?.explicitSelection == true &&
                                        skill?.enabled == true,
                                    canGenerate: canGenerate,
                                  ),
                                ],
                              ],
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                  (height) {
                    if (_composerHeight != height) {
                      setState(() => _composerHeight = height);
                    }
                  },
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 渲染社区规则条款引用标签：带版本号时可点击弹窗查阅条款详情，否则退化为静态标签。
  Widget _termsCitation(AiKnowledgeCitation source, AppLocalizations l10n) {
    final theme = Theme.of(context);
    final title = '${l10n.t('ai.knowledge.terms')} #${source.id}';
    if (source.version == null) return PillTag(label: title);
    return TextButton(
      style: TextButton.styleFrom(
        backgroundColor: theme.colorScheme.secondaryContainer.withValues(
          alpha: 0.7,
        ),
        foregroundColor: theme.colorScheme.onSecondaryContainer,
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        minimumSize: Size.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        shape: const StadiumBorder(),
        textStyle: theme.textTheme.labelMedium,
      ),
      onPressed: () => _openTerms(source, title),
      child: Text(title),
    );
  }
}

/// AI 写作/知识问答历史会话分页选择弹窗。
/// 按当前模式（`purpose`）及知识作用域拉取会话列表，并通过 `validateAiConversationPage` 校验分页游标推进合法性。
class _HistoryDialog extends StatefulWidget {
  const _HistoryDialog({
    required this.api,
    required this.knowledge,
    this.knowledgeScope,
    this.groupId,
  });
  final AiWritingApi api;
  final bool knowledge;
  final AiKnowledgeScope? knowledgeScope;
  final int? groupId;
  @override
  State<_HistoryDialog> createState() => _HistoryDialogState();
}

class _HistoryDialogState extends State<_HistoryDialog> {
  final _items = <AiConversation>[];
  String? _next;
  bool _loading = false;
  bool _first = true;
  bool _failed = false;
  @override
  void initState() {
    super.initState();
    _load();
  }

  /// 加载下一页历史会话，防重入并过滤不符合当前页面用途的条目。
  Future<void> _load() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _failed = false;
    });
    try {
      final cursor = _first ? null : _next;
      final page = await widget.api.listConversations(
        purpose: widget.knowledge ? 'knowledge' : 'writing',
        afterId: cursor,
        knowledgeScope: widget.knowledgeScope,
        groupId: widget.groupId,
      );
      if (!mounted) return;
      // 校验后端返回的游标确实向前推进，防止异常循环分页。
      final next = validateAiConversationPage(
        page.items.map((item) => item.id),
        cursor,
        page.nextCursor,
      );
      setState(() {
        _items.addAll(
          page.items.where(
            (item) =>
                item.purpose == (widget.knowledge ? 'knowledge' : 'writing'),
          ),
        );
        _next = next;
        _first = false;
      });
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(l10n.t('ai.writing.history')),
      content: SizedBox(
        width: 500,
        height: MediaQuery.sizeOf(context).height * 0.5,
        child: Column(
          children: [
            Expanded(
              child: _items.isEmpty && !_loading && !_failed
                  ? Center(
                      child: Text(
                        l10n.t(
                          widget.knowledge
                              ? 'ai.knowledge.history_empty'
                              : 'ai.writing.history_empty',
                        ),
                      ),
                    )
                  : ListView.builder(
                      itemCount: _items.length,
                      itemBuilder: (context, index) {
                        final item = _items[index];
                        return ListTile(
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(AppRadius.md),
                          ),
                          title: Text(
                            item.title?.isNotEmpty == true
                                ? item.title!
                                : item.id,
                          ),
                          subtitle: Text(item.updatedAt),
                          onTap: () => Navigator.pop(context, item.id),
                        );
                      },
                    ),
            ),
            if (_loading) const ListTileSkeleton(),
            if (_failed) Text(l10n.t('ai.writing.history_failed')),
            if (!_loading && (_failed || _next != null))
              TextButton(
                onPressed: _load,
                child: Text(
                  l10n.t(_failed ? 'common.retry' : 'ai.writing.more'),
                ),
              ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(l10n.t('ai.writing.cancel')),
        ),
      ],
    );
  }
}
