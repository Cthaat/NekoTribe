// 帖子与正文内容外部链接预览卡片组件，实现“作用域隔离 + 可视视口惰性加载”。
// 外层 `ContentLinkPreview` 负责锁定文本所属登录态/端点作用域并缓存首个外链提取结果；
// 内层 `_DisplayedLinkPreview` 监听滚动、前后台生命周期与路由可见性，仅当卡片真实进入屏幕可视区域
// 才订阅 `_previewProvider` 发起网络抓取，既减少离屏流量，也防止切号或切环境后泄露旧会话文本中的链接。

import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../core/auth/token_store.dart';
import '../../../core/config/app_config.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/viewport_visibility.dart';
import '../data/link_preview_api.dart';
import '../domain/link_preview.dart';

/// 预览请求所属的会话与环境作用域快照，用于 Riverpod family 缓存隔离与过期结果丢弃。
typedef _PreviewScope = ({
  TokenStore store,
  int revision,
  int endpoint,
  AppConfig config,
  bool enabled,
});

/// 唯一标识某条链接预览请求的复合键（目标 URL + 会话作用域）。
typedef _PreviewRequest = ({Uri url, _PreviewScope scope});

/// 链接预览 API 客户端 Provider，随 `apiClientProvider` 重建。
final linkPreviewApiProvider = Provider<LinkPreviewApi>(
  (ref) => LinkPreviewApi(ref.watch(apiClientProvider)),
);

/// 追踪当前可发起链接预览的会话与端点作用域；一旦发生登出、切号或切换后端，自动失效并触发下游重建。
final _previewScopeProvider = Provider.autoDispose<_PreviewScope>((ref) {
  final config = ref.watch(appConfigProvider);
  final store = ref.watch(tokenStoreProvider);
  final signedIn = ref.watch(
    authSessionProvider.select((s) => s.isAuthenticated),
  );
  // 订阅 TokenStore 会话版本变更通知，确保会话切换期间立即将 enabled 置为 false
  final stop = store.listenSessionChanges(ref.invalidateSelf);
  ref.onDispose(stop);
  return (
    store: store,
    revision: store.revision,
    endpoint: store.endpointRevision,
    config: config,
    enabled: signedIn && !store.isSessionChanging,
  );
});

/// 按 `(url, scope)` 缓存单条链接预览请求；销毁时自动取消 Dio 请求，任何网络/解析异常静默降级为 null。
final _previewProvider = FutureProvider.autoDispose
    .family<V2LinkPreview?, _PreviewRequest>((ref, request) async {
      final scope = ref.watch(_previewScopeProvider);
      if (!scope.enabled || scope != request.scope) return null;
      final api = ref.watch(linkPreviewApiProvider);
      final cancel = CancelToken();
      ref.onDispose(cancel.cancel);
      try {
        final result = await api.read(request.url, cancelToken: cancel);
        // 请求返回后再次校验会话版本与后端端点未漂移，防止切号瞬间返回旧结果
        if (cancel.isCancelled ||
            scope.store.isSessionChanging ||
            scope.store.revision != scope.revision ||
            scope.store.endpointRevision != scope.endpoint) {
          return null;
        }
        return result;
      } catch (_) {
        // 链接预览属于增强信息，抓取失败或被目标站拒绝时不干扰主内容展示
        return null;
      }
    });

/// 嵌入帖子/回复底部的外部链接预览组件；自动从 `markdown ?? content` 提取首个站外链接并按需渲染卡片。
class ContentLinkPreview extends ConsumerStatefulWidget {
  /// 创建内容链接预览组件；可传入 `onOpenLink` 覆写默认外跳浏览器行为（便于测试或定制打开策略）。
  const ContentLinkPreview({
    super.key,
    required this.content,
    this.markdown,
    this.onOpenLink,
  });

  /// 纯文本回退内容。
  final String content;

  /// 优先用于 AST 解析的原始 Markdown 文本（可选）。
  final String? markdown;

  /// 可选的自定义外链点击打开回调。
  final Future<bool> Function(Uri)? onOpenLink;

  @override
  ConsumerState<ContentLinkPreview> createState() => _ContentLinkPreviewState();
}

class _ContentLinkPreviewState extends ConsumerState<ContentLinkPreview> {
  String? _lastSource;
  AppConfig? _lastConfig;
  _PreviewScope? _sourceScope;
  Uri? _candidate;

  @override
  void didUpdateWidget(covariant ContentLinkPreview oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 文本变更时解除旧作用域锁定，允许新内容按当前会话重新解析与抓取
    if ((oldWidget.markdown ?? oldWidget.content) !=
        (widget.markdown ?? widget.content)) {
      _sourceScope = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final source = widget.markdown ?? widget.content;
    if (!mayHaveLinkPreview(source) ||
        !ref.watch(authSessionProvider.select((s) => s.isAuthenticated))) {
      return const SizedBox.shrink();
    }
    final scope = ref.watch(_previewScopeProvider);
    if (!scope.enabled) return const SizedBox.shrink();
    // 切号或切换后端后，仍在栈内的旧页面可能保留上一个账号的帖子正文；
    // 锁定内容首次绑定时的作用域，在文本替换或重新挂载前禁止向新会话/新后端发送旧 URL。
    // A still-mounted route can retain text from the previous login/backend.
    // Do not send that URL again until its content is replaced or remounted.
    _sourceScope ??= scope;
    if (_sourceScope != scope) return const SizedBox.shrink();
    // 仅在源文本或配置变更时重新执行 Markdown AST 外链抽取，避免每次 build 重复解析
    if (_lastSource != source || !identical(_lastConfig, scope.config)) {
      _lastSource = source;
      _lastConfig = scope.config;
      // 排除 API 服务、对象存储及 Web 当前站点域名，只为真正的外部网页生成链接预览
      final hosts =
          {
                Uri.tryParse(scope.config.apiBaseUrl)?.host,
                Uri.tryParse(scope.config.storageBaseUrl)?.host,
                if (kIsWeb) Uri.base.host,
              }
              .whereType<String>()
              .map((host) => host.replaceFirst(RegExp(r'\.$'), ''))
              .toSet();
      _candidate = firstPreviewUrl(source, excludedHosts: hosts);
    }
    final url = _candidate;
    if (url == null) return const SizedBox.shrink();
    final request = (url: url, scope: scope);
    return _DisplayedLinkPreview(
      key: ValueKey(request),
      request: request,
      onOpenLink: widget.onOpenLink,
    );
  }
}

/// 负责视口曝光检测与实际预览卡片渲染的内部组件；以 `ValueKey(request)` 隔离不同链接的曝光状态。
class _DisplayedLinkPreview extends ConsumerStatefulWidget {
  const _DisplayedLinkPreview({
    super.key,
    required this.request,
    this.onOpenLink,
  });

  final _PreviewRequest request;
  final Future<bool> Function(Uri)? onOpenLink;

  @override
  ConsumerState<_DisplayedLinkPreview> createState() =>
      _DisplayedLinkPreviewState();
}

class _DisplayedLinkPreviewState extends ConsumerState<_DisplayedLinkPreview>
    with WidgetsBindingObserver {
  Set<ScrollPosition> _positions = {};
  bool _routeVisible = true;
  bool _queued = false;
  bool _displayed = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // 当路由被压栈遮挡或 Ticker 暂停时视作不可见，延迟曝光判定
    _routeVisible =
        TickerMode.valuesOf(context).enabled &&
        (ModalRoute.isCurrentOf(context) ?? true);
    if (_displayed) return;
    // 动态订阅外层纵向与横向 Scrollable 的位置变化，以在滚动进屏瞬间触发检测
    final positions = {
      Scrollable.maybeOf(context, axis: Axis.vertical)?.position,
      Scrollable.maybeOf(context, axis: Axis.horizontal)?.position,
    }.whereType<ScrollPosition>().toSet();
    for (final position in _positions.difference(positions)) {
      position.removeListener(_checkNextFrame);
    }
    for (final position in positions.difference(_positions)) {
      position.addListener(_checkNextFrame);
    }
    _positions = positions;
    _checkNextFrame();
  }

  @override
  void didUpdateWidget(covariant _DisplayedLinkPreview oldWidget) {
    super.didUpdateWidget(oldWidget);
    _checkNextFrame();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) => _checkNextFrame();

  @override
  void didChangeMetrics() => _checkNextFrame();

  /// 合并调度至当前帧末执行视口相交检测：仅当路由可见、应用处于前台且组件落入可视视口时才解锁网络请求。
  void _checkNextFrame() {
    if (_queued || _displayed || !_routeVisible) return;
    _queued = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _queued = false;
      final lifecycle = WidgetsBinding.instance.lifecycleState;
      if (!mounted ||
          !_routeVisible ||
          (lifecycle != null && lifecycle != AppLifecycleState.resumed) ||
          !intersectsVisibleViewport(context)) {
        return;
      }
      // 一旦触发过曝光即解绑滚动监听，避免后续滚动产生无用回调
      _stopListeningToScroll();
      setState(() => _displayed = true);
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  /// 解除对所有祖先 `ScrollPosition` 的滚动监听。
  void _stopListeningToScroll() {
    for (final position in _positions) {
      position.removeListener(_checkNextFrame);
    }
    _positions = {};
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _stopListeningToScroll();
    super.dispose();
  }

  /// 点击卡片后在外部浏览器（或注入回调）打开链接，触发前再次确认所属会话作用域仍有效。
  Future<void> _open(Uri url) async {
    if (ref.read(_previewScopeProvider) != widget.request.scope) return;
    try {
      final open = widget.onOpenLink;
      if (open != null) {
        await open(url);
      } else {
        await launchUrl(url, mode: LaunchMode.externalApplication);
      }
    } catch (_) {
      // 目标设备可能未注册可用外部浏览器，静默忽略拉起异常
      // The platform may have no browser registered.
    }
  }

  @override
  Widget build(BuildContext context) {
    // 尚未进入可视视口前返回 1x1 占位锚点，保证 RenderBox 具有非零边界供 intersectsVisibleViewport 判定
    if (!_displayed) return const SizedBox.square(dimension: 1);
    final preview = ref.watch(_previewProvider(widget.request)).asData?.value;
    if (preview == null) return const SizedBox.shrink();
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final social = SocialColors.of(context);
    final shape = RoundedSuperellipseBorder(
      borderRadius: BorderRadius.circular(AppRadius.tile),
    );
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: Material(
          color: social.surfaceSubtle,
          shape: shape,
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            customBorder: shape,
            onTap: () => unawaited(_open(preview.url)),
            child: Padding(
              padding: const EdgeInsets.all(10),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    preview.siteName.isEmpty
                        ? preview.url.host
                        : preview.siteName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.labelSmall?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                  if (preview.title.isNotEmpty)
                    Text(
                      preview.title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.titleSmall,
                    ),
                  if (preview.description.isNotEmpty)
                    Text(
                      preview.description,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodySmall,
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
