// 服务端点配置与连通性检测页面，支持在预设环境与自定义 API / WebSocket / Storage 地址间切换。
// 自动维护 WS 与 Storage 对 API 同源地址的跟随派生，在 Web 环境下拦截混合协议传输，
// 并通过可注入的 `probe` 探测器异步校验 API 与媒体服务就绪态，保存后触发 `appConfigProvider` 生效。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/config/app_config.dart';
import '../../../core/network/endpoint_probe.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';

/// 服务端点切换与自定义配置页面。
///
/// `probe` 允许在测试中注入假探测器替代真实网络探测，默认使用 `probeDeploymentEndpoints`。
class EndpointScreen extends ConsumerStatefulWidget {
  const EndpointScreen({super.key, this.probe = probeDeploymentEndpoints});

  /// 端点就绪态探测回调。
  final Future<EndpointChecks> Function(AppConfig config) probe;

  @override
  ConsumerState<EndpointScreen> createState() => _EndpointScreenState();
}

/// `EndpointScreen` 状态类，管理三组地址输入、同源跟随逻辑、保存锁与探测版本防竞态。
class _EndpointScreenState extends ConsumerState<EndpointScreen> {
  late final TextEditingController _apiCtl;
  late final TextEditingController _wsCtl;
  late final TextEditingController _storageCtl;
  // 为 true 表示 WS / Storage 未被用户手动覆盖，会随 API 地址变化自动同源派生。
  bool _followRealtime = true;
  bool _followStorage = true;
  String? _pendingError;
  bool _saving = false;
  bool _checking = false;
  EndpointChecks? _readiness;
  // 探测递增版本号，用于在地址修改或再次探测时丢弃旧探测结果。
  int _probeVersion = 0;

  @override
  void initState() {
    super.initState();
    final cfg = ref.read(appConfigProvider);
    _apiCtl = TextEditingController(text: cfg.apiBaseUrl);
    _wsCtl = TextEditingController(text: cfg.wsBaseUrl);
    _storageCtl = TextEditingController(text: cfg.storageBaseUrl);
    _updateFollowing(cfg);
  }

  @override
  void dispose() {
    _apiCtl.dispose();
    _wsCtl.dispose();
    _storageCtl.dispose();
    super.dispose();
  }

  /// 将给定 `AppConfig` 的三项地址回填到输入框，并重新计算同源跟随状态。
  void _syncFieldsFrom(AppConfig cfg) {
    _apiCtl.text = cfg.apiBaseUrl;
    _wsCtl.text = cfg.wsBaseUrl;
    _storageCtl.text = cfg.storageBaseUrl;
    _updateFollowing(cfg);
  }

  /// 判断 WS 与 Storage 是否为空或与 API 派生值一致，以决定是否保持自动跟随。
  void _updateFollowing(AppConfig cfg) {
    final shared = _derivedEndpoints(cfg.apiBaseUrl);
    String clean(String address) =>
        address.trim().replaceFirst(RegExp(r'/+$'), '');
    _followRealtime =
        cfg.wsBaseUrl.trim().isEmpty ||
        clean(cfg.wsBaseUrl) == shared?.wsBaseUrl;
    _followStorage =
        cfg.storageBaseUrl.trim().isEmpty ||
        clean(cfg.storageBaseUrl) == shared?.storageBaseUrl;
  }

  /// 尝试仅凭 `api` 地址推导同源完整配置，地址格式非法时返回 `null`。
  AppConfig? _derivedEndpoints(String api) {
    try {
      return AppConfig.fromCustom(apiBaseUrl: api);
    } on FormatException {
      return null;
    }
  }

  /// API 输入变更回调：同步更新处于跟随模式的 WS/Storage 文本框并清除过期探测结果。
  void _apiChanged(String api) {
    final derived = _derivedEndpoints(api);
    if (derived != null) {
      if (_followRealtime) _wsCtl.text = derived.wsBaseUrl;
      if (_followStorage) _storageCtl.text = derived.storageBaseUrl;
    }
    setState(() {
      _clearProbe();
      _pendingError = null;
    });
  }

  /// 作废当前及在途的连通性探测状态。
  void _clearProbe() {
    _probeVersion++;
    _readiness = null;
    _checking = false;
  }

  /// 构造待验证的临时配置，先做浏览器混合协议校验，再异步探测 API 与媒体服务就绪态。
  Future<void> _checkEndpoint() async {
    final attempt = ++_probeVersion;
    setState(() {
      _checking = true;
      _readiness = null;
      _pendingError = null;
    });
    try {
      final config = AppConfig.fromCustom(
        apiBaseUrl: _apiCtl.text,
        wsBaseUrl: _followRealtime ? '' : _wsCtl.text,
        storageBaseUrl: _followStorage ? '' : _storageCtl.text,
      );
      final browserPage = ref.read(appConfigProvider.notifier).browserPage;
      // 浏览器 HTTPS 页面下若配置了非加密 HTTP/WS 端点，直接阻止探测并提示混合协议错误。
      if (hasMixedEndpointTransport(config, browserPage)) {
        throw const BrowserEndpointTransportException();
      }
      final result = await widget.probe(config);
      // 忽略已被后续编辑或新一轮探测替代的过期响应。
      if (!mounted || attempt != _probeVersion) return;
      setState(() => _readiness = result);
    } on BrowserEndpointTransportException {
      if (!mounted || attempt != _probeVersion) return;
      final l10n = AppLocalizations.of(context);
      setState(() => _pendingError = l10n.t('endpoint.mixed_transport'));
    } on FormatException {
      if (!mounted || attempt != _probeVersion) return;
      final l10n = AppLocalizations.of(context);
      setState(() => _pendingError = l10n.t('endpoint.invalid_addresses'));
    } finally {
      if (mounted && attempt == _probeVersion) {
        setState(() => _checking = false);
      }
    }
  }

  /// 切换到指定 ID 的预设部署环境。
  Future<void> _applyPreset(String id) => _saveEndpoint(
    () => ref.read(appConfigProvider.notifier).selectPreset(id),
    '已切换到 ${_presetLabel(id)}',
  );

  /// 保存自定义端点配置；跟随模式下传入空串交由 `AppConfig` 自动派生同源地址。
  Future<void> _applyCustom() => _saveEndpoint(
    () => ref
        .read(appConfigProvider.notifier)
        .setCustom(
          apiBaseUrl: _apiCtl.text,
          wsBaseUrl: _followRealtime ? '' : _wsCtl.text,
          storageBaseUrl: _followStorage ? '' : _storageCtl.text,
        ),
    '自定义端点已保存',
  );

  /// 将 WS 与 Storage 重置为当前 API 输入对应的同源地址并恢复跟随模式。
  void _useSameOrigin() {
    try {
      final config = AppConfig.fromCustom(apiBaseUrl: _apiCtl.text);
      _syncFieldsFrom(config);
      setState(() {
        _clearProbe();
        _pendingError = null;
      });
    } on FormatException {
      final l10n = AppLocalizations.of(context);
      setState(() => _pendingError = l10n.t('endpoint.invalid_addresses'));
    }
  }

  /// 恢复应用编译期/内置默认端点配置。
  Future<void> _reset() => _saveEndpoint(
    () => ref.read(appConfigProvider.notifier).resetToDefaults(),
    '已恢复为默认配置',
  );

  /// 统一执行端点持久化流程，期间锁定页面交互并将校验/传输异常映射为本地化提示。
  Future<void> _saveEndpoint(
    Future<void> Function() save,
    String confirmation,
  ) async {
    setState(() {
      _saving = true;
      _pendingError = null;
      _clearProbe();
    });
    try {
      await save();
      if (!mounted) return;
      _syncFieldsFrom(ref.read(appConfigProvider));
      _toast(confirmation);
    } catch (error) {
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      setState(
        () => _pendingError = l10n.t(
          switch (error) {
            BrowserEndpointTransportException() => 'endpoint.mixed_transport',
            FormatException() => 'endpoint.invalid_addresses',
            _ => 'endpoint.save_failed',
          },
        ),
      );
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  /// 根据预设 ID 获取用于提示的可读名称，找不到时回退显示原始 ID。
  String _presetLabel(String id) {
    final ctl = ref.read(appConfigProvider.notifier);
    return ctl.presetById(id)?.label ?? id;
  }

  /// 弹出短时底部反馈提示。
  void _toast(String msg) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(msg), duration: const Duration(seconds: 2)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final cfg = ref.watch(appConfigProvider);
    final controller = ref.read(appConfigProvider.notifier);
    final presets = controller.presets;

    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('endpoint.title'))),
      // 保存切换端点期间冻结整页手势，防止并发触发多个切换请求。
      body: AbsorbPointer(
        absorbing: _saving,
        child: Align(
          alignment: Alignment.topCenter,
          child: ConstrainedBox(
            constraints: const BoxConstraints(
              maxWidth: AppBreakpoints.contentMaxWidth,
            ),
            child: ListView(
              padding: const EdgeInsets.all(16),
              children: [
                Container(
                  padding: const EdgeInsets.all(16),
                  decoration: BoxDecoration(
                    color: theme.colorScheme.primary.withValues(alpha: 0.06),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(
                      color: theme.colorScheme.primary.withValues(alpha: 0.2),
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Icon(
                            Icons.dns_outlined,
                            size: 18,
                            color: theme.colorScheme.primary,
                          ),
                          const SizedBox(width: 8),
                          Text(
                            l10n.t('endpoint.current'),
                            style: theme.textTheme.titleSmall?.copyWith(
                              fontWeight: FontWeight.w700,
                              color: theme.colorScheme.primary,
                            ),
                          ),
                          const Spacer(),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 3,
                            ),
                            decoration: BoxDecoration(
                              color: theme.colorScheme.primary,
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(
                              cfg.isCustom
                                  ? l10n.t('endpoint.custom')
                                  : (controller
                                            .presetById(cfg.presetId ?? '')
                                            ?.label ??
                                        cfg.presetId ??
                                        ''),
                              style: theme.textTheme.labelSmall?.copyWith(
                                color: theme.colorScheme.onPrimary,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      _KvRow(label: 'API', value: cfg.apiBaseUrl),
                      _KvRow(label: 'WS', value: cfg.wsBaseUrl),
                      _KvRow(label: 'Storage', value: cfg.storageBaseUrl),
                    ],
                  ),
                ),
                const SizedBox(height: 20),
                Text(
                  l10n.t('endpoint.presets'),
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 8),
                ...presets.map((p) {
                  final selected = p.id == cfg.presetId;
                  return Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: InkWell(
                      onTap: _saving ? null : () => _applyPreset(p.id),
                      borderRadius: BorderRadius.circular(14),
                      child: Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: theme.cardTheme.color,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(
                            color: selected
                                ? theme.colorScheme.primary
                                : theme.dividerColor,
                            width: selected ? 2 : 1,
                          ),
                        ),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Padding(
                              padding: const EdgeInsets.only(top: 2, right: 8),
                              child: Icon(
                                selected
                                    ? Icons.radio_button_checked
                                    : Icons.radio_button_unchecked,
                                color: selected
                                    ? theme.colorScheme.primary
                                    : theme.colorScheme.outline,
                              ),
                            ),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    p.label,
                                    style: theme.textTheme.titleSmall?.copyWith(
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                  if (p.description != null &&
                                      p.description!.isNotEmpty)
                                    Padding(
                                      padding: const EdgeInsets.only(top: 4),
                                      child: Text(
                                        p.description!,
                                        style: theme.textTheme.bodySmall
                                            ?.copyWith(
                                              color: theme
                                                  .colorScheme
                                                  .onSurfaceVariant,
                                            ),
                                      ),
                                    ),
                                  Padding(
                                    padding: const EdgeInsets.only(top: 6),
                                    child: Text(
                                      'API: ${p.apiBaseUrl}\nWS:  ${p.wsBaseUrl}\nFile: ${p.storageBaseUrl}',
                                      style: TextStyle(
                                        fontFamily: 'monospace',
                                        fontSize: 12,
                                        color:
                                            theme.colorScheme.onSurfaceVariant,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  );
                }),
                const SizedBox(height: 16),
                Text(
                  l10n.t('endpoint.custom_section'),
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: _apiCtl,
                  onChanged: _apiChanged,
                  decoration: const InputDecoration(
                    labelText: 'API Base URL',
                    hintText: 'http://host:port',
                    prefixIcon: Icon(Icons.link),
                  ),
                  keyboardType: TextInputType.url,
                  autocorrect: false,
                ),
                Wrap(
                  spacing: 8,
                  children: [
                    TextButton(
                      onPressed: _useSameOrigin,
                      child: Text(l10n.t('endpoint.use_same_origin')),
                    ),
                    OutlinedButton(
                      onPressed: _checking || _saving ? null : _checkEndpoint,
                      child: Text(l10n.t('endpoint.check_readiness')),
                    ),
                  ],
                ),
                if (_checking)
                  Semantics(
                    liveRegion: true,
                    child: Text(l10n.t('endpoint.readiness.checking')),
                  )
                else if (_readiness case final result?)
                  Semantics(
                    liveRegion: true,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(l10n.t('endpoint.readiness.${result.api.name}')),
                        Text(
                          l10n.t(
                            'endpoint.media_readiness.${result.media.name}',
                          ),
                        ),
                      ],
                    ),
                  ),
                const SizedBox(height: 12),
                TextField(
                  controller: _wsCtl,
                  onChanged: (value) => setState(() {
                    _followRealtime = value.trim().isEmpty;
                    _pendingError = null;
                  }),
                  decoration: InputDecoration(
                    labelText: 'WebSocket Base URL',
                    hintText: 'ws://host:port',
                    helperText: _followRealtime
                        ? l10n.t('endpoint.follows_api')
                        : null,
                    prefixIcon: const Icon(Icons.swap_horiz),
                  ),
                  keyboardType: TextInputType.url,
                  autocorrect: false,
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: _storageCtl,
                  onChanged: (value) => setState(() {
                    _followStorage = value.trim().isEmpty;
                    _clearProbe();
                    _pendingError = null;
                  }),
                  decoration: InputDecoration(
                    labelText: 'Storage Base URL',
                    hintText: 'http://host:port',
                    helperText: _followStorage
                        ? l10n.t('endpoint.follows_api')
                        : null,
                    prefixIcon: const Icon(Icons.storage_outlined),
                  ),
                  keyboardType: TextInputType.url,
                  autocorrect: false,
                ),
                if (_pendingError != null) ...[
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
                            _pendingError!,
                            style: TextStyle(color: theme.colorScheme.error),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: 16),
                Row(
                  children: [
                    Expanded(
                      child: FilledButton.icon(
                        onPressed: _saving ? null : _applyCustom,
                        icon: const Icon(Icons.save_outlined),
                        label: Text(l10n.t('endpoint.apply_custom')),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: _saving ? null : _reset,
                        icon: const Icon(Icons.restore),
                        label: Text(l10n.t('endpoint.reset')),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 24),
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: theme.colorScheme.tertiary.withValues(alpha: 0.1),
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(
                        Icons.info_outline,
                        color: theme.colorScheme.tertiary,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          l10n.t('endpoint.hint'),
                          style: theme.textTheme.bodySmall,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 当前生效端点卡片中的「键值」单行展示组件，支持长按选中复制等宽 URL。
class _KvRow extends StatelessWidget {
  const _KvRow({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 64,
            child: Text(label, style: Theme.of(context).textTheme.labelMedium),
          ),
          Expanded(
            child: SelectableText(
              value,
              style: const TextStyle(fontFamily: 'monospace'),
            ),
          ),
        ],
      ),
    );
  }
}
