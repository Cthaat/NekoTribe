// 公开小组 AI 草稿助手页面。
// 面向公开活跃小组的群主与管理员，串联权限校验、历史会话分页、流式（SSE）草稿生成与取消、
// 远端一致性校验后的审阅编辑、防重发确认的发帖/公告发布，以及云端草稿保存全流程。
// 当登录会话变更或关键 API Provider 重建时，页面会立即中止在途请求并清空作用域以隔离跨账号数据。
import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../groups/domain/group_models.dart';
import '../../posts/domain/post_draft.dart';
import '../../posts/presentation/post_draft_scope.dart';
import '../data/ai_group_draft_api.dart';
import '../data/ai_writing_api.dart';
import 'ai_quota_notice.dart';
import 'ai_skill_metadata.dart';

/// 校验当前用户是否有权使用小组 AI 草稿能力。
/// 仅公开（`public`）且处于启用状态小组内的活跃群主（`owner`）或管理员（`admin`）允许访问。
bool canUseGroupDrafts(V2Group group) =>
    group.privacy == 'public' &&
    group.isActive == 1 &&
    group.membership.status == 'active' &&
    (group.membership.role == 'owner' || group.membership.role == 'admin');

/// 公开小组 AI 草稿生成与审阅发布页面。
class AiGroupDraftScreen extends ConsumerStatefulWidget {
  const AiGroupDraftScreen({
    super.key,
    required this.groupId,
    required this.slug,
  });

  /// 目标小组数字 ID，用于后端会话、草稿生成与发帖接口。
  final int groupId;

  /// 目标小组路由 slug，用于拉取小组详情与跳转帖子页面。
  final String slug;

  @override
  ConsumerState<AiGroupDraftScreen> createState() => _AiGroupDraftScreenState();
}

/// 页面互斥异步操作阶段，确保同一时刻仅允许一个网络流程在途。
enum _Phase { load, page, generate, review, publish, saveDraft, delete }

class _AiGroupDraftScreenState extends ConsumerState<AiGroupDraftScreen> {
  /// 审阅态下的草稿正文编辑控制器。
  final _edited = TextEditingController();

  /// 生成草稿时可选的检索关键词输入控制器。
  final _search = TextEditingController();

  /// 去除首尾空白后的检索关键词。
  String get _searchTerm => _search.text.trim();

  /// 校验检索词合法性：UTF-8 编码不超过 256 字节、无损可逆且不含 ASCII 控制字符。
  bool get _invalidSearch {
    final term = _searchTerm;
    final bytes = utf8.encode(term);
    return bytes.length > 256 ||
        utf8.decode(bytes) != term ||
        RegExp(r'[\x00-\x1f\x7f]').hasMatch(term);
  }

  /// 当前选择的草稿生成类型（默认周报）。
  GroupDraftKind _kind = GroupDraftKind.weeklyReport;

  /// 是否显式指定小组简报技能（`false` 表示由服务端自动路由技能）。
  bool _explicitSkill = false;

  /// 当前小组下已加载的草稿会话历史列表。
  List<GroupDraftConversation> _history = [];

  /// 当前选中会话的消息窗口（按序号升序存储）。
  List<GroupDraftMessage> _messages = [];

  /// 兼容旧版服务端标志：当服务端忽略 `before_sequence` 时降级为前向滚动扫描分页。
  bool _forwardOnly = false;

  /// 是否已拉取到最早期一页消息，用于控制“加载更早”按钮展示。
  bool _oldestPageComplete = false;

  /// 判断当前会话是否仍存在更早的未加载消息。
  bool get _hasOlderMessages =>
      !_oldestPageComplete && (_messages.firstOrNull?.sequence ?? 0) > 1;

  /// 正在审阅编辑中的助手草稿消息快照；非空时进入审阅模式并锁定生成区。
  GroupDraftMessage? _review;

  /// `_selected` 为当前选中会话 ID，`_next` 为历史分页游标，`_notice` 为顶部状态提示键。
  String? _selected, _next, _notice;

  /// 触发 AI 配额限流后需等待的重试秒数。
  int _quotaRetry = 0;

  /// AI 写作/草稿功能可用性状态（`loading`/`enabled`/`unknown` 等）。
  String _availability = 'loading';

  /// 后端返回的 `group` 技能可用性元数据。
  AiSkillAvailability? _skill;

  /// 后端模型配置修订版本号，用于展示当前生效配置。
  int? _modelConfigRevision;

  /// 已验证权限的小组展示名称。
  String _groupName = '';

  /// 最近一次成功发布的小组帖子 ID，用于渲染“查看帖子”快捷入口。
  int? _published;

  /// 最近一次已成功保存到云端草稿的内容快照，用于避免重复提交相同草稿。
  V2PostDraftInput? _savedDraftInput;

  /// 发布请求已发出但未确认结果（例如网络超时/异常中断），防止用户盲目连点造成重复发帖。
  bool _publicationUnconfirmed = false;

  /// 用户已勾选“确认核查后重试发布”复选框。
  bool _publicationRetryConfirmed = false;

  /// 是否需要用户二次确认后才允许再次点击发布。
  bool get _publicationNeedsConfirmation =>
      _publicationUnconfirmed && !_publicationRetryConfirmed;

  /// `_allowed` 表示通过小组权限校验，`_needsRefresh` 表示本地视图可能过期需刷新，`_expired` 表示会话已失效锁定。
  bool _allowed = false, _needsRefresh = false, _expired = false;

  /// 发布草稿时是否勾选作为小组公告置顶发布。
  bool _announcement = false;

  /// 是否展开当前会话的删除确认卡片。
  bool _deleteConfirm = false;

  /// 当前正在执行的异步阶段，非空时页面处于忙碌态。
  _Phase? _phase;

  /// 当前在途请求的取消令牌（仅允许单一并发请求）。
  CancelToken? _current;

  /// SSE 流式生成期间实时累积的文本预览缓冲区。
  String _preview = '';

  /// 取消监听 `tokenStoreProvider` 会话变更事件的回调句柄。
  VoidCallback? _stopListening;

  @override
  void initState() {
    super.initState();
    _stopListening = ref.read(tokenStoreProvider).listenSessionChanges(_expire);
    _reload();
  }

  @override
  void didUpdateWidget(covariant AiGroupDraftScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.groupId == oldWidget.groupId && widget.slug == oldWidget.slug) {
      return;
    }
    // 路由切换到不同小组时，中止旧小组的在途请求并清空作用域后重新拉取。
    _current?.cancel();
    _current = null;
    _phase = null;
    _preview = '';
    _clearScope();
    if (!_expired) {
      _notice = null;
      _reload();
    }
  }

  @override
  void dispose() {
    _stopListening?.call();
    _current?.cancel();
    _edited.dispose();
    _search.dispose();
    super.dispose();
  }

  /// 退出审阅编辑态并重置发布确认、云端草稿缓存与公告勾选状态。
  void _clearReview() {
    _review = null;
    _savedDraftInput = null;
    _publicationUnconfirmed = false;
    _publicationRetryConfirmed = false;
    _deleteConfirm = false;
    _edited.clear();
    _announcement = false;
  }

  /// 当服务端返回 404 表明指定会话已不存在时，从本地历史移除该会话并清空消息与审阅态。
  void _forgetConversation(String id) {
    _history = _history.where((item) => item.id != id).toList();
    _selected = null;
    _messages = [];
    _forwardOnly = false;
    _needsRefresh = false;
    _clearReview();
    _notice = 'conversationMissing';
  }

  /// 清空当前小组相关的全部内存状态（用于无权限、切换小组或会话过期熔断）。
  void _clearScope() {
    _allowed = false;
    _groupName = '';
    _history = [];
    _messages = [];
    _forwardOnly = false;
    _explicitSkill = false;
    _search.clear();
    _selected = null;
    _next = null;
    _published = null;
    _needsRefresh = false;
    _availability = 'loading';
    _skill = null;
    _modelConfigRevision = null;
    _clearReview();
  }

  /// 会话变更或核心 Provider 重建时的熔断回调：立即取消在途请求、锁定页面并清除当前作用域数据。
  void _expire() {
    if (!mounted || _expired) return;
    _current?.cancel();
    setState(() {
      _expired = true;
      _phase = null;
      _current = null;
      _notice = 'sessionChanged';
      _clearScope();
    });
  }

  /// 统一的互斥异步任务执行器与上下文守卫。
  /// 职责包括：
  /// 1. 阻止并发重叠操作、已过期页面或会话切换过渡期内的请求；
  /// 2. 捕获本次调用的 `revision`、目标小组与 Provider 实例快照，提供 `valid()` 校验回调防串扰；
  /// 3. 统一归类 404/401/403/409/503、配额限流与阶段专属异常，并在 `finally` 中安全复位阶段状态。
  Future<void> _work(
    _Phase phase,
    Future<void> Function(
      AiGroupDraftApi api,
      CancelToken token,
      bool Function() valid,
    )
    action, {
    String? historyConversationId,
  }) async {
    if (_current != null || _expired) return;
    final store = ref.read(tokenStoreProvider);
    if (store.isSessionChanging) return;
    final revision = store.revision;
    final api = ref.read(aiGroupDraftApiProvider);
    final groups = ref.read(groupsApiProvider);
    final groupId = widget.groupId;
    final slug = widget.slug;
    final token = CancelToken();
    // 快照有效性断言：每次 await 返回后调用，确保组件未卸载、未切号、未换小组且 Provider 未重建。
    bool valid() =>
        mounted &&
        identical(_current, token) &&
        !_expired &&
        !token.isCancelled &&
        store.revision == revision &&
        widget.groupId == groupId &&
        widget.slug == slug &&
        identical(ref.read(groupsApiProvider), groups) &&
        identical(ref.read(tokenStoreProvider), store) &&
        identical(ref.read(aiGroupDraftApiProvider), api);
    setState(() {
      _current = token;
      _phase = phase;
      _notice = null;
    });
    try {
      await action(api, token, valid);
    } catch (error) {
      if (!valid()) return;
      final status = error is ApiException ? error.statusCode : null;
      setState(() {
        // 读取特定历史会话遇到 404 时，视为会话已被他人删除并清理本地记录。
        if (status == 404 &&
            historyConversationId != null &&
            _selected == historyConversationId) {
          _forgetConversation(historyConversationId);
          return;
        }
        // 鉴权失效或权限不足时立即清空当前小组作用域并提示无权限。
        if (status == 401 || status == 403) {
          _clearScope();
          _notice = 'forbidden';
          return;
        }
        // 保存云端草稿失败不破坏当前审阅编辑内容，仅展示保存失败提示。
        if (phase == _Phase.saveDraft) {
          _notice = 'saveCloudFailed';
          return;
        }
        // 生成阶段命中配额限流时提取冷却秒数并展示配额提示。
        final retry = phase == _Phase.generate ? aiQuotaRetry(error) : null;
        if (retry != null) {
          _quotaRetry = retry;
          _notice = 'quota';
          return;
        }
        // 非分页请求的异常可能导致本地消息与服务端状态脱节，标记需刷新；
        // 发布与全量加载阶段保留审阅草稿，避免用户丢失手工修改内容或防重发标记。
        if (phase != _Phase.page) {
          _messages = [];
          _needsRefresh = true;
          if (phase != _Phase.publish && phase != _Phase.load) _clearReview();
        }
        _notice = phase == _Phase.publish && _publicationUnconfirmed
            ? 'publishFailed'
            : phase == _Phase.delete
            ? 'deleteFailed'
            : status == 409
            ? 'conflict'
            : status == 503
            ? 'unavailable'
            : 'requestFailed';
      });
    } finally {
      if (valid()) {
        setState(() {
          _phase = null;
          _preview = '';
          _current = null;
        });
      }
    }
  }

  /// 拉取并合并当前小组的草稿会话历史分页，过滤掉非本小组或非 `group` 用途的条目并按 ID 去重。
  Future<void> _pageHistory(
    AiGroupDraftApi api,
    CancelToken token,
    bool Function() valid,
    String? after,
  ) async {
    final page = await api.history(widget.groupId, after, token);
    if (!valid()) return;
    final entries = <String, GroupDraftConversation>{
      if (after != null)
        for (final item in _history) item.id: item,
      for (final item in page.items)
        if (item.purpose == 'group' && item.groupId == widget.groupId)
          item.id: item,
    };
    setState(() {
      _history = entries.values.toList();
      _next = page.next;
    });
  }

  /// 旧版服务端兼容辅助：从前向后滚动分页并保留序号小于 `before` 的最后 50 条消息。
  Future<List<GroupDraftMessage>> _readForwardPage(
    AiGroupDraftApi api,
    CancelToken token,
    String id, {
    List<GroupDraftMessage> initial = const [],
    int before = 10000000000,
  }) async {
    final entries = [...initial];
    var after = entries.lastOrNull?.sequence ?? 0;
    while (!token.isCancelled) {
      final page = await api.messages(id, after, 50, token);
      entries.addAll(page.where((message) => message.sequence < before));
      if (entries.length > 50) entries.removeRange(0, entries.length - 50);
      final last = page.lastOrNull?.sequence ?? after;
      if (page.length < 50 || last >= before) return entries;
      after = last;
    }
    throw const FormatException('Cancelled group history');
  }

  /// 读取会话最新一页消息（最多 50 条），并自动探测服务端是否支持 `before_sequence` 倒序窗口。
  Future<({List<GroupDraftMessage> messages, bool forwardOnly})> _readMessages(
    AiGroupDraftApi api,
    CancelToken token,
    String id,
  ) async {
    final entries = await api.messages(id, 0, 50, token, before: 10000000000);
    // Older servers may ignore before_sequence and return the first page.
    // 若返回满 50 条且首条序号恰好为 1，判定服务端忽略了 before 参数，降级为前向扫描至末尾。
    if (entries.length < 50 || entries.first.sequence != 1) {
      return (messages: entries, forwardOnly: false);
    }
    final messages = await _readForwardPage(api, token, id, initial: entries);
    return (messages: messages, forwardOnly: true);
  }

  /// 向上翻页加载更早的历史消息，并拼接到 `_messages` 头部。
  Future<void> _loadOlder() async {
    final id = _selected;
    final first = _messages.firstOrNull?.sequence;
    if (!_allowed ||
        _needsRefresh ||
        id == null ||
        first == null ||
        !_hasOlderMessages) {
      return;
    }
    await _work(_Phase.page, (api, token, valid) async {
      final page = _forwardOnly
          ? await _readForwardPage(api, token, id, before: first)
          : await api.messages(id, 0, 50, token, before: first);
      if (valid()) {
        setState(() {
          _messages = [...page, ..._messages];
          _oldestPageComplete = page.length < 50;
        });
      }
    }, historyConversationId: id);
  }

  /// 全量刷新页面状态：重验小组权限、并发拉取历史与 AI 可用性，并对当前选中会话与审阅草稿做一致性对账。
  Future<void> _reload() => _work(_Phase.load, (api, token, valid) async {
    final previousReview = _review;
    setState(() {
      _publicationRetryConfirmed = false;
      _allowed = false;
      _availability = 'loading';
      _skill = null;
      _modelConfigRevision = null;
      _messages = [];
      _deleteConfirm = false;
    });
    // 先校验小组元数据与当前用户角色权限，防止越权加载或跨小组误访问。
    final group = await ref.read(groupsApiProvider).getGroup(widget.slug);
    if (!valid()) return;
    if (group.groupId != widget.groupId || !canUseGroupDrafts(group)) {
      setState(() {
        _clearScope();
        _notice = 'forbidden';
      });
      return;
    }
    setState(() {
      _groupName = group.name;
    });
    await Future.wait([
      _pageHistory(api, token, valid, null),
      _readAvailability(token, valid),
    ]);
    if (!valid()) return;
    final id = _selected;
    var messages = <GroupDraftMessage>[];
    var forwardOnly = false;
    GroupDraftMessage? freshReview;
    if (id != null) {
      try {
        final recent = await _readMessages(api, token, id);
        messages = recent.messages;
        forwardOnly = recent.forwardOnly;
        if (!valid()) return;
        // 若刷新前正在审阅某条草稿，优先在最新窗口中定位；若已被顶出窗口，则按其序号定点补查核验。
        if (previousReview != null) {
          freshReview = messages
              .where((row) => row.id == previousReview.id)
              .firstOrNull;
          if (freshReview == null &&
              messages.isNotEmpty &&
              previousReview.sequence < messages.first.sequence) {
            final page = await api.messages(
              id,
              previousReview.sequence - 1,
              1,
              token,
            );
            freshReview = page.firstOrNull;
          }
        }
      } on ApiException catch (error) {
        if (!error.isNotFound) rethrow;
        messages = [];
        forwardOnly = false;
        if (valid()) setState(() => _forgetConversation(id));
      }
    }
    if (valid()) {
      setState(() {
        _allowed = true;
        _messages = messages;
        _oldestPageComplete = messages.length < 50;
        _forwardOnly = forwardOnly;
        _needsRefresh = false;
        // 仅当远端最新记录与本地正在审阅的草稿完全一致时恢复审阅态，否则清理并提示版本冲突。
        if (previousReview != null && _selected != null) {
          final fresh = freshReview;
          if (fresh != null && _sameDraft(previousReview, fresh)) {
            _review = fresh;
            _notice = 'reviewRestored';
          } else {
            _clearReview();
            _notice = 'conflict';
          }
        }
      });
    }
  });

  /// 查询 AI 写作/草稿功能可用性、`group` 技能元数据与模型配置修订号，异常时降级为 `unknown`。
  Future<void> _readAvailability(
    CancelToken token,
    bool Function() valid,
  ) async {
    String state;
    AiSkillAvailability? skill;
    int? modelConfigRevision;
    try {
      final flags = await ref
          .read(aiWritingApiProvider)
          .availabilityWithCancel(token);
      state = flags.workflowStatus(forModeration: false);
      skill = flags.skills['group'];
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

  /// 打开指定历史会话并加载其最新消息；若点击的是当前已选会话则转为全量刷新。
  Future<void> _open(GroupDraftConversation item) {
    if (_selected == item.id) return _reload();
    return _work(_Phase.load, (api, token, valid) async {
      setState(() {
        _selected = item.id;
        _messages = [];
        _published = null;
        _clearReview();
      });
      final result = await _readMessages(api, token, item.id);
      if (valid()) {
        setState(() {
          _messages = result.messages;
          _oldestPageComplete = result.messages.length < 50;
          _forwardOnly = result.forwardOnly;
          _needsRefresh = false;
        });
      }
    }, historyConversationId: item.id);
  }

  /// 清空当前选中会话与消息缓冲，准备开启新的草稿生成会话。
  void _newConversation() => setState(() {
    _selected = null;
    _messages = [];
    _notice = null;
    _published = null;
    _needsRefresh = false;
    _clearReview();
  });

  /// 发起小组草稿流式（SSE）生成流程：
  /// 1. 若尚未选中会话则先惰性创建并插入历史列表顶部；
  /// 2. 携带当前最新序号、草稿类型、显式技能开关及可选搜索词流式接收 `onDelta` 预览；
  /// 3. 生成结束后回读权威消息列表；若已落库但回读因瞬时故障失败，提示 `generationSaved` 引导刷新。
  Future<void> _generate() async {
    if (!_allowed ||
        _needsRefresh ||
        _invalidSearch ||
        _review != null ||
        _deleteConfirm ||
        _availability != 'enabled') {
      return;
    }
    final kind = _kind;
    final explicitSkill = _explicitSkill;
    final searchTerm = _searchTerm;
    await _work(_Phase.generate, (api, token, valid) async {
      var id = _selected;
      // 尚未绑定会话时惰性创建新会话并置顶至历史列表。
      if (id == null) {
        final item = await api.create(widget.groupId, token);
        if (!valid()) return;
        id = item.id;
        setState(() {
          _selected = item.id;
          _history = [item, ..._history.where((row) => row.id != item.id)];
        });
      }
      final sequence = _messages.isEmpty ? 0 : _messages.last.sequence;
      final generated = await api.generate(
        id,
        kind,
        sequence,
        token,
        explicitlySelectGroupBrief: explicitSkill,
        searchTerm: searchTerm.isEmpty ? null : searchTerm,
        onDelta: (text) {
          if (valid()) setState(() => _preview += text);
        },
      );
      if (!valid()) return;
      // 生成流结束后切换为加载态并回读服务端持久化后的权威消息与来源引用。
      setState(() {
        _phase = _Phase.load;
        _preview = '';
      });
      try {
        final result = await _readMessages(api, token, id);
        if (!valid()) return;
        setState(() {
          _messages = result.messages;
          _oldestPageComplete = result.messages.length < 50;
          _forwardOnly = result.forwardOnly;
          if (!generated) _notice = 'insufficient';
        });
      } catch (error) {
        if (!valid()) return;
        final status = error is ApiException ? error.statusCode : null;
        // 若未生成成功或遇到鉴权/不存在错误则交由外层 `_work` 统一处理；
        // 否则表明草稿已保存但拉取最新列表失败，标记需刷新并给出温和提示。
        if (!generated || status == 401 || status == 403 || status == 404) {
          rethrow;
        }
        setState(() {
          _messages = [];
          _needsRefresh = true;
          _clearReview();
          _notice = 'generationSaved';
        });
      }
    });
  }

  /// 二次确认后删除当前选中的草稿会话，并同步清理本地历史记录与审阅状态。
  Future<void> _removeConversation() async {
    final id = _selected;
    if (id == null || !_allowed || !_deleteConfirm || _needsRefresh) return;
    await _work(_Phase.delete, (api, token, valid) async {
      await api.remove(id, token);
      if (!valid()) return;
      setState(() {
        _history = _history.where((row) => row.id != id).toList();
        _selected = null;
        _messages = [];
        _clearReview();
        _notice = 'deleted';
      });
    });
  }

  /// 中止正在进行中的草稿流式生成请求；因服务端可能已部分落库，置 `_needsRefresh = true` 要求刷新对账。
  void _cancel() {
    if (_phase != _Phase.generate) return;
    _current?.cancel();
    setState(() {
      _current = null;
      _phase = null;
      _preview = '';
      _needsRefresh = true;
      _messages = [];
      _notice = 'cancelled';
    });
  }

  /// 向服务端定点拉取目标序号处的消息，校验待审阅/待发布草稿与远端权威快照是否一致。
  Future<bool> _matchesCurrent(
    AiGroupDraftApi api,
    CancelToken token,
    String id,
    GroupDraftMessage message,
  ) async {
    final page = await api.messages(id, message.sequence - 1, 1, token);
    if (page.isEmpty) return false;
    return _sameDraft(message, page.first);
  }

  /// 比较两条草稿消息是否在 ID、序号、助手角色、正文内容以及非空引用来源上完全一致。
  bool _sameDraft(GroupDraftMessage message, GroupDraftMessage current) {
    return current.id == message.id &&
        current.sequence == message.sequence &&
        current.role == 'assistant' &&
        current.content == message.content &&
        current.sources.isNotEmpty &&
        listEquals(current.sources, message.sources);
  }

  /// 将当前消息视图标记为过期冲突态并清空审阅区，提示用户刷新后重新核验。
  void _markStale() => setState(() {
    _messages = [];
    _needsRefresh = true;
    _clearReview();
    _notice = 'conflict';
  });

  /// 校验指定助手草稿与服务端一致后进入审阅编辑态（无引用来源的草稿禁止审阅发布）。
  Future<void> _startReview(GroupDraftMessage message) async {
    final id = _selected;
    if (id == null ||
        !_allowed ||
        _needsRefresh ||
        _deleteConfirm ||
        message.sources.isEmpty) {
      return;
    }
    await _work(_Phase.review, (api, token, valid) async {
      final matches = await _matchesCurrent(api, token, id, message);
      if (!valid()) return;
      if (!matches) {
        _markStale();
        return;
      }
      setState(() {
        _review = message;
        _savedDraftInput = null;
        _edited.text = message.content;
        _announcement = false;
        _published = null;
      });
    });
  }

  /// 将审阅编辑后的草稿正式发布为小组帖子或公告。
  /// 发布前先复验远端草稿快照一致性，并提前置 `_publicationUnconfirmed = true`：
  /// 若网络中途失败，用户须先跳转核查小组帖子并手动勾选确认后才能重试，避免重复发帖。
  Future<void> _publish() async {
    final id = _selected, draft = _review, content = _edited.text.trim();
    if (id == null ||
        draft == null ||
        !_allowed ||
        _needsRefresh ||
        _publicationNeedsConfirmation ||
        content.isEmpty ||
        utf8.encode(content).length > 4000) {
      return;
    }
    final announcement = _announcement;
    final groupId = widget.groupId;
    final groups = ref.read(groupsApiProvider);
    await _work(_Phase.publish, (api, token, valid) async {
      final matches = await _matchesCurrent(api, token, id, draft);
      if (!valid()) return;
      if (!matches) {
        _markStale();
        return;
      }
      // 发起非幂等发帖请求前先标记“未确认”，防止异常中断后被无条件重放。
      _publicationUnconfirmed = true;
      _publicationRetryConfirmed = false;
      final post = await groups.createPost(
        groupId: groupId,
        content: content,
        isAnnouncement: announcement,
        cancelToken: token,
      );
      if (valid()) {
        setState(() {
          _clearReview();
          _published = post.postId;
          _notice = 'published';
        });
      }
    });
  }

  /// 将当前审阅编辑中的草稿保存至用户云端帖子草稿箱。
  /// 保存前校验 `PostDraftScope` 会话作用域、远端草稿一致性，并对完全相同的草稿内容做幂等跳过。
  Future<void> _saveToCloudDraft() async {
    final id = _selected;
    final draft = _review;
    final content = _edited.text;
    if (id == null ||
        draft == null ||
        !_allowed ||
        _needsRefresh ||
        utf8.encode(content).length > 4000) {
      return;
    }
    final scope = PostDraftScope(ref);
    if (!scope.isCurrent(ref)) return;
    final input = V2PostDraftInput(
      groupId: widget.groupId,
      content: content,
      announcement: _announcement,
    );
    await _work(_Phase.saveDraft, (api, token, valid) async {
      final matches = await _matchesCurrent(api, token, id, draft);
      if (!valid() || !scope.isCurrent(ref)) return;
      if (!matches) {
        _markStale();
        return;
      }
      // 若本次内容与上次已成功入库的云端草稿完全一致，直接跳过重复写入。
      if (_savedDraftInput?.matches(input) == true) return;
      await scope.api.save(input, cancel: token);
      if (valid() && scope.isCurrent(ref)) {
        setState(() {
          _savedDraftInput = input;
          _notice = 'savedToCloud';
        });
      }
    });
  }

  /// 导航至目标小组帖子详情页，若提供 `commentId` 则定位到指定评论。
  void _openPost(int postId, {int? commentId}) {
    final path = '/groups/${Uri.encodeComponent(widget.slug)}/posts/$postId';
    context.push(commentId == null ? path : '$path?comment=$commentId');
  }

  @override
  Widget build(BuildContext context) {
    // 监听核心 API Provider 重建（通常发生在切换环境或登录态重置），立即触发会话过期熔断。
    ref.listen(aiGroupDraftApiProvider, (old, next) {
      if (old != null && !identical(old, next)) _expire();
    });
    ref.listen(groupsApiProvider, (old, next) {
      if (old != null && !identical(old, next)) _expire();
    });
    ref.listen(aiWritingApiProvider, (old, next) {
      if (old != null && !identical(old, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    String label(String name) => l10n.t('ai.groupDraft.$name');
    final theme = Theme.of(context);
    final busy = _phase != null;
    final availability = _availability;
    final notice = _notice;
    final published = _published;
    final editedBytes = _review == null
        ? 0
        : utf8.encode(_edited.text.trim()).length;
    return Scaffold(
      appBar: AppBar(
        title: Text(label('title')),
        actions: [
          IconButton(
            key: const Key('group-draft-refresh'),
            tooltip: l10n.t('common.refresh'),
            icon: const Icon(Icons.refresh),
            onPressed: busy || _expired ? null : _reload,
          ),
        ],
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              // 顶部状态反馈区：在途进度条、无障碍实时提示、已发布帖子与未确认发帖核查入口。
              if (busy) const LinearProgressIndicator(),
              if (busy)
                Semantics(
                  liveRegion: true,
                  child: Text(
                    label(_phase == _Phase.generate ? 'generating' : 'working'),
                  ),
                ),
              if (notice != null)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Semantics(
                    liveRegion: true,
                    child: Text(
                      notice == 'quota'
                          ? aiQuotaNotice(l10n, _quotaRetry)
                          : label(notice),
                    ),
                  ),
                ),
              if (published != null)
                Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () => _openPost(published),
                    child: Text(label('openPost')),
                  ),
                ),
              if (_publicationUnconfirmed && !busy)
                Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () => context.push(
                      '/groups/${Uri.encodeComponent(widget.slug)}',
                    ),
                    child: Text(label('checkGroupPosts')),
                  ),
                ),
              // 通过权限校验后的主操作区：历史会话、生成控制栏、审阅编辑器与助手草稿列表。
              if (_allowed) ...[
                Text(_groupName, style: theme.textTheme.titleSmall),
                if (_skill != null || _modelConfigRevision != null)
                  AiSkillMetadata(
                    skill: _skill,
                    modelConfigRevision: _modelConfigRevision,
                  ),
                if (availability != 'enabled')
                  Semantics(
                    liveRegion: true,
                    child: Text(l10n.t('ai.availability.$availability')),
                  ),
                // 历史会话工具栏与可滚动会话列表。
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(label('history'), style: theme.textTheme.titleMedium),
                    TextButton(
                      onPressed: busy ? null : _newConversation,
                      child: Text(label('new')),
                    ),
                    if (_selected != null && _review == null)
                      TextButton(
                        onPressed: busy || _needsRefresh
                            ? null
                            : () => setState(() => _deleteConfirm = true),
                        child: Text(label('delete')),
                      ),
                    if (_next != null)
                      TextButton(
                        onPressed: busy
                            ? null
                            : () => _work(
                                _Phase.page,
                                (api, token, valid) =>
                                    _pageHistory(api, token, valid, _next),
                              ),
                        child: Text(label('more')),
                      ),
                  ],
                ),
                if (_history.isEmpty && !busy) Text(label('noHistory')),
                if (_history.isNotEmpty)
                  SizedBox(
                    height: 128,
                    child: ListView.builder(
                      primary: false,
                      itemCount: _history.length,
                      itemBuilder: (_, index) {
                        final item = _history[index];
                        return ListTile(
                          dense: true,
                          selected: _selected == item.id,
                          title: Text(
                            item.title?.isNotEmpty == true
                                ? item.title!
                                : label('untitled'),
                          ),
                          subtitle: Text(
                            item.updatedAt,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          onTap: busy ? null : () => _open(item),
                        );
                      },
                    ),
                  ),
                const SizedBox(height: 12),
                // 删除当前会话的二次确认面板。
                if (_deleteConfirm)
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(label('deleteQuestion')),
                          Wrap(
                            spacing: 8,
                            children: [
                              TextButton(
                                onPressed: busy ? null : _removeConversation,
                                child: Text(label('confirmDelete')),
                              ),
                              TextButton(
                                onPressed: busy
                                    ? null
                                    : () => setState(
                                        () => _deleteConfirm = false,
                                      ),
                                child: Text(l10n.t('common.cancel')),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                // 生成参数控制区：草稿类型、技能选择、可选检索词、发起生成与取消按钮。
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    DropdownButton<GroupDraftKind>(
                      value: _kind,
                      hint: Text(label('kind')),
                      items: GroupDraftKind.values
                          .map(
                            (kind) => DropdownMenuItem(
                              value: kind,
                              child: Text(label(kind.key)),
                            ),
                          )
                          .toList(),
                      onChanged: busy || _review != null
                          ? null
                          : (value) {
                              if (value != null) setState(() => _kind = value);
                            },
                    ),
                    Semantics(
                      label: label('skill'),
                      child: DropdownButton<bool>(
                        value: _explicitSkill,
                        items: [
                          DropdownMenuItem(
                            value: false,
                            child: Text(label('automaticSkill')),
                          ),
                          DropdownMenuItem(
                            value: true,
                            child: Text(label('groupBriefSkill')),
                          ),
                        ],
                        onChanged: busy || _review != null
                            ? null
                            : (value) {
                                if (value != null) {
                                  setState(() => _explicitSkill = value);
                                }
                              },
                      ),
                    ),
                    if (_review == null)
                      SizedBox(
                        width: 220,
                        child: TextField(
                          key: const Key('group-draft-search'),
                          controller: _search,
                          enabled: !busy,
                          onChanged: (_) => setState(() {}),
                          decoration: InputDecoration(
                            labelText: label('searchTerm'),
                          ),
                        ),
                      ),
                    FilledButton(
                      onPressed:
                          busy ||
                              _needsRefresh ||
                              _invalidSearch ||
                              availability != 'enabled' ||
                              _review != null ||
                              _deleteConfirm
                          ? null
                          : _generate,
                      child: Text(label('generate')),
                    ),
                    if (_phase == _Phase.generate)
                      OutlinedButton(
                        onPressed: _cancel,
                        child: Text(l10n.t('common.cancel')),
                      ),
                  ],
                ),
                // SSE 流式生成阶段的实时文本预览区。
                if (_preview.isNotEmpty && _phase == _Phase.generate)
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 160),
                    child: SingleChildScrollView(child: Text(_preview)),
                  ),
                if (_invalidSearch && _review == null)
                  Text(
                    label('searchInvalid'),
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                // 审阅编辑卡片：支持修改正文（限 4000 UTF-8 字节）、切换公告、防重发确认与存云端草稿。
                if (_review != null)
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            label('reviewTitle'),
                            style: theme.textTheme.titleSmall,
                          ),
                          const SizedBox(height: 8),
                          TextField(
                            key: const Key('group-draft-editor'),
                            controller: _edited,
                            enabled: !busy,
                            minLines: 3,
                            maxLines: 7,
                            onChanged: (_) => setState(() {}),
                            decoration: InputDecoration(
                              labelText: label('draftText'),
                              counterText: label(
                                'draftBytes',
                              ).replaceFirst('{bytes}', '$editedBytes'),
                              errorText: editedBytes > 4000
                                  ? label('tooLong')
                                  : null,
                              border: const OutlineInputBorder(),
                            ),
                          ),
                          CheckboxListTile(
                            contentPadding: EdgeInsets.zero,
                            title: Text(label('publishAsAnnouncement')),
                            value: _announcement,
                            onChanged: busy
                                ? null
                                : (value) => setState(
                                    () => _announcement = value ?? false,
                                  ),
                          ),
                          if (_publicationUnconfirmed && !_needsRefresh)
                            CheckboxListTile(
                              contentPadding: EdgeInsets.zero,
                              title: Text(label('confirmPublicationRetry')),
                              value: _publicationRetryConfirmed,
                              onChanged: busy
                                  ? null
                                  : (value) => setState(() {
                                      _publicationRetryConfirmed =
                                          value ?? false;
                                    }),
                            ),
                          Wrap(
                            spacing: 8,
                            runSpacing: 4,
                            children: [
                              FilledButton(
                                onPressed:
                                    busy ||
                                        _needsRefresh ||
                                        _publicationNeedsConfirmation ||
                                        editedBytes == 0 ||
                                        editedBytes > 4000
                                    ? null
                                    : _publish,
                                child: Text(label('confirmPublish')),
                              ),
                              TextButton(
                                key: const Key('ai-group-save-cloud-draft'),
                                onPressed: busy || _needsRefresh || editedBytes > 4000
                                    ? null
                                    : _saveToCloudDraft,
                                child: Text(l10n.t('draft.save')),
                              ),
                              TextButton(
                                onPressed: busy
                                    ? null
                                    : () => setState(_clearReview),
                                child: Text(l10n.t('common.cancel')),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                // 按倒序渲染助手生成的草稿卡片：展示正文（无来源时标记过期）、模型/配置/工具信息、可点击引用来源与审阅入口。
                for (final message in _messages.reversed.where(
                  (entry) => entry.role == 'assistant',
                ))
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          SelectableText(
                            message.sources.isEmpty
                                ? label('staleDraft')
                                : message.content,
                          ),
                          if (message.sources.isNotEmpty &&
                              message.modelVersion != null)
                            Text(
                              '${l10n.t('ai.modelVersion')} · ${message.modelVersion}',
                              style: theme.textTheme.bodySmall,
                            ),
                          if (message.sources.isNotEmpty &&
                              message.configRevision != null)
                            Text(
                              l10n
                                  .t('ai.replyConfigRevision')
                                  .replaceAll(
                                    '{revision}',
                                    '${message.configRevision}',
                                  ),
                              style: theme.textTheme.bodySmall,
                            ),
                          if (message.tools.isNotEmpty)
                            Text(
                              label('usedTools').replaceAll(
                                '{tools}',
                                message.tools
                                    .map(label)
                                    .join(
                                      l10n.locale.languageCode == 'en'
                                          ? ', '
                                          : '、',
                                    ),
                              ),
                              style: theme.textTheme.bodySmall,
                            ),
                          if (message.sources.isNotEmpty) ...[
                            const SizedBox(height: 8),
                            Text(
                              label('sources'),
                              style: theme.textTheme.labelMedium,
                            ),
                            Wrap(
                              spacing: 6,
                              children: [
                                for (final source in message.sources)
                                  TextButton(
                                    onPressed: () => _openPost(
                                      source.postId,
                                      commentId: source.kind == 'comment'
                                          ? source.id
                                          : null,
                                    ),
                                    child: Text(
                                      '${label(source.kind)} #${source.id}',
                                    ),
                                  ),
                              ],
                            ),
                            OutlinedButton(
                              onPressed:
                                  busy ||
                                      _needsRefresh ||
                                      _review != null ||
                                      _deleteConfirm
                                  ? null
                                  : () => _startReview(message),
                              child: Text(label('review')),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                if (_hasOlderMessages)
                  TextButton(
                    onPressed: busy || _needsRefresh ? null : _loadOlder,
                    child: Text(l10n.t('chat.dm.load_older')),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
