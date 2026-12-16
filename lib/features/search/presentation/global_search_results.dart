// 全局聚合搜索结果页面，按帖子、用户、群组、标签四类分节展示高亮命中项并支持游标翻页。
// 关键安全不变量：页面订阅 `TokenStore` 会话变化与 `globalSearchApiProvider` 重建，一旦发生切号或切换后端，
// 立刻进入 `_expired` 过期态并清空已有搜索结果，避免原会话可见的私密命中泄露到新会话中；
// 群组命中因搜索接口仅返回数字 ID 而路由需要 `slug`，点击前执行登录态守卫并二次解析群组详情。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../domain/global_search_page.dart';

/// 编译期功能开关（`--dart-define=NEKOTRIBE_GLOBAL_SEARCH=false` 可关闭全局搜索入口）。
const globalSearchEnabled = bool.fromEnvironment(
  'NEKOTRIBE_GLOBAL_SEARCH',
  defaultValue: true,
);

/// 全局聚合搜索结果展示页面，初始化时自动针对 `query` 发起首页查询。
class GlobalSearchResults extends ConsumerStatefulWidget {
  /// 构造全局搜索结果页面。
  const GlobalSearchResults({super.key, required this.query});

  /// 用户提交的搜索关键词。
  final String query;

  @override
  ConsumerState<GlobalSearchResults> createState() =>
      _GlobalSearchResultsState();
}

class _GlobalSearchResultsState extends ConsumerState<GlobalSearchResults> {
  GlobalSearchPage? _page;
  late final VoidCallback _stop;
  String? _requestCursor;
  Object? _error;
  bool _loading = false;
  bool _expired = false;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    // 若进入页面时正处于会话切换中，直接置为过期态而不发起可能归属不明的搜索请求
    _expired = store.isSessionChanging;
    _stop = store.listenSessionChanges(_expire);
    ref.listenManual(globalSearchApiProvider, (_, _) => _expire());
    _load(null);
  }

  @override
  void dispose() {
    _stop();
    super.dispose();
  }

  /// 会话或搜索 API 实例变化时将当前结果页标记为过期，立即清空命中缓存与错误状态。
  void _expire() {
    if (!mounted || _expired) return;
    setState(() {
      _expired = true;
      _page = null;
      _requestCursor = null;
      _error = null;
    });
  }

  /// 按指定游标拉取一页搜索结果（`cursor == null` 表示首页），拒绝服务端返回重复游标以防分页死循环。
  Future<void> _load(String? cursor) async {
    if (_expired || _loading) return;
    setState(() {
      _loading = true;
      _requestCursor = cursor;
      // 服务端每次分页响应仅确认该页命中在当前权限下可见，翻页前主动清空旧页数据
      // Each response confirms visibility only for the hits on that page.
      _page = null;
      _error = null;
    });
    try {
      final result = await ref
          .read(globalSearchApiProvider)
          .search(widget.query, cursor: cursor);
      if (!mounted || _expired) return;
      if (cursor != null && cursor == result.nextCursor) {
        throw const FormatException('Repeated search cursor');
      }
      setState(() => _page = result);
    } catch (error) {
      if (!mounted || _expired) return;
      setState(() => _error = error);
    } finally {
      if (mounted && !_expired) setState(() => _loading = false);
    }
  }

  /// 响应点击单条搜索命中并跳转至对应详情路由；通过 `identical(page, _page)` 隔离过时页面点击事件。
  Future<void> _open(
    GlobalSearchPage page,
    SearchSection section,
    SearchHit hit,
  ) async {
    if (!identical(page, _page)) return;
    final id = Uri.encodeComponent(hit.id);
    switch (section) {
      case SearchSection.posts:
        context.push('/posts/$id');
      case SearchSection.users:
        context.push('/users/$id');
      case SearchSection.tags:
        context.push('/tags/$id');
      case SearchSection.groups:
        // 群组详情页按 slug 寻址且需先通过登录校验，因此通过 `groupId` 二次查询群组并核对身份一致性
        if (!requireAuthenticatedAction(context, ref)) return;
        try {
          final group = await ref
              .read(groupsApiProvider)
              .getGroupById(int.parse(hit.id));
          if (!mounted ||
              !identical(page, _page) ||
              group.groupId.toString() != hit.id) {
            return;
          }
          context.push('/groups/${Uri.encodeComponent(group.slug)}');
        } catch (error) {
          if (mounted && identical(page, _page)) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(content: Text(ErrorView.describe(context, error))),
            );
          }
        }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text(_expired ? l10n.t('search.global') : widget.query),
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: _body(l10n),
        ),
      ),
    );
  }

  /// 按“会话过期 > 加载中 > 异常重试 > 全空提示 > 分节列表”优先级构建主体视图。
  Widget _body(AppLocalizations l10n) {
    if (_expired) return EmptyView(message: l10n.t('search.session_changed'));
    if (_loading) return const LoadingView();
    if (_error != null) {
      // 错误重试携带原 `_requestCursor`，确保翻页失败时重试同一游标而非重置回首页
      return ErrorView(error: _error!, onRetry: () => _load(_requestCursor));
    }
    final page = _page;
    if (page == null || page.sections.values.every((rows) => rows.isEmpty)) {
      return EmptyView(message: l10n.t('search.empty'));
    }

    // 将非空分节展平为单一 ListView 数据源：`hit == null` 代表分节标题行，`hit != null` 代表具体命中卡片
    final entries = <(SearchSection, SearchHit?)>[
      for (final section in SearchSection.values)
        if (page.sections[section]!.isNotEmpty) ...[
          (section, null),
          for (final hit in page.sections[section]!) (section, hit),
        ],
    ];
    return ListView.builder(
      padding: const EdgeInsets.all(16),
      itemCount: entries.length + (page.nextCursor == null ? 0 : 1),
      itemBuilder: (context, index) {
        if (index == entries.length) {
          return TextButton(
            onPressed: () => _load(page.nextCursor),
            child: Text(MaterialLocalizations.of(context).nextPageTooltip),
          );
        }
        final (section, hit) = entries[index];
        if (hit == null) {
          final key = switch (section) {
            SearchSection.posts => 'search.posts',
            SearchSection.users => 'search.users',
            SearchSection.groups => 'group.title',
            SearchSection.tags => 'group.tags',
          };
          return Semantics(
            header: true,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Text(
                '${l10n.t(key)} (${page.counts[section]})',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
          );
        }
        return SurfaceCard(
          margin: const EdgeInsets.only(bottom: 8),
          onTap: () => _open(page, section, hit),
          child: Text.rich(
            TextSpan(
              children: [
                for (final part in hit.parts)
                  TextSpan(
                    text: part.text,
                    style: part.matched
                        ? const TextStyle(fontWeight: FontWeight.bold)
                        : null,
                  ),
              ],
            ),
          ),
        );
      },
    );
  }
}
