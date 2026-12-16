// 自定义 AI 服务商（BYOK）配置页面，支持预设服务商切换、模型与 API Key 保存、连通性测试及移除。
// 强绑定页面创建时的 `TokenStore` / `AiUserProviderApi` 实例与会话/端点版本号，
// 一旦检测到切号、登出或端点变化立即失效页面并清空明文密钥缓冲区，变更后同步失效 `aiAvailabilityProvider`。

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/token_store.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../../ai/data/ai_user_provider_api.dart';

/// 页面异步操作类型；枚举 `name` 同步用于拼接 `ai.provider.<name>Failed` 错误文案键。
enum _Action { load, save, test, remove }

/// 用户级 AI 服务商与 API Key 设置页面。
class AiProviderSettingsScreen extends ConsumerStatefulWidget {
  const AiProviderSettingsScreen({super.key});

  @override
  ConsumerState<AiProviderSettingsScreen> createState() =>
      _AiProviderSettingsScreenState();
}

/// `AiProviderSettingsScreen` 状态类，维护表单校验、请求防重入与会话隔离逻辑。
class _AiProviderSettingsScreenState
    extends ConsumerState<AiProviderSettingsScreen> {
  final _model = TextEditingController();
  final _key = TextEditingController();
  // 打开页面时捕获的依赖实例与版本号快照，用于跨会话安全校验。
  late final AiUserProviderApi _api;
  late final TokenStore _tokens;
  late final int _sessionRevision;
  late final int _endpointRevision;
  late final VoidCallback _stopSessionListener;
  AiUserProviderSettings? _settings;
  AiProviderPresetId _preset = AiProviderPresetId.defaultService;
  bool _enabled = false;
  bool _expired = false;
  CancelToken? _request;
  String? _notice;

  /// 判断当前页面是否仍归属于打开时的有效登录会话与端点。
  bool get _current =>
      mounted &&
      !_expired &&
      identical(ref.read(tokenStoreProvider), _tokens) &&
      identical(ref.read(aiUserProviderApiProvider), _api) &&
      !_tokens.isSessionChanging &&
      _tokens.revision == _sessionRevision &&
      _tokens.endpointRevision == _endpointRevision &&
      ref.read(authSessionProvider).isAuthenticated;

  /// 无在途请求且服务端允许配置用户级 AI 服务商时返回 `true`。
  bool get _canEdit => _request == null && _settings?.setupAvailable == true;

  /// 判断本次保存是否必须输入新 API Key（首次配置、未配密钥、需重连或更换了预设服务商）。
  bool get _needsKey {
    final saved = _settings?.config;
    return saved == null ||
        !saved.keyConfigured ||
        saved.reconnectRequired ||
        saved.preset != _preset;
  }

  /// 表单是否满足保存条件：模型名合法，且无需新密钥或已填写合法新密钥。
  bool get _canSave =>
      _canEdit &&
      AiUserProviderApi.validModel(_model.text.trim()) &&
      (_key.text.isEmpty ? !_needsKey : AiUserProviderApi.validKey(_key.text));

  /// 是否允许执行连通性测试：仅针对已保存且与当前表单完全一致的配置，避免测试未落盘草稿。
  bool get _canTest {
    final saved = _settings?.config;
    return _canEdit &&
        saved != null &&
        !_needsKey &&
        _key.text.isEmpty &&
        saved.model == _model.text.trim() &&
        saved.enabled == _enabled;
  }

  @override
  void initState() {
    super.initState();
    _api = ref.read(aiUserProviderApiProvider);
    _tokens = ref.read(tokenStoreProvider);
    _sessionRevision = _tokens.revision;
    _endpointRevision = _tokens.endpointRevision;
    // 监听令牌会话或端点版本变化，一旦发生切换立即失效页面。
    _stopSessionListener = _tokens.listenSessionChanges(() {
      if (_tokens.isSessionChanging ||
          _tokens.revision != _sessionRevision ||
          _tokens.endpointRevision != _endpointRevision) {
        _expire();
      }
    });
    ref.listenManual(aiUserProviderApiProvider, (_, next) {
      if (!identical(next, _api)) _expire();
    });
    ref.listenManual(tokenStoreProvider, (_, next) {
      if (!identical(next, _tokens)) _expire();
    });
    // 认证状态就绪后：未认证直接失效，已认证且尚未拉取过数据时自动加载配置。
    ref.listenManual(authSessionProvider, (_, next) {
      if (next.loading) return;
      if (!next.isAuthenticated) {
        _expire();
      } else if (_settings == null && _notice == null) {
        _run(_Action.load);
      }
    }, fireImmediately: true);
  }

  /// 标记页面因会话变化失效，取消在途请求并清空内存中的敏感密钥与模型输入。
  void _expire() {
    if (!mounted || _expired) return;
    _request?.cancel();
    setState(() {
      _expired = true;
      _request = null;
      _settings = null;
      _notice = null;
      _key.clear();
      _model.clear();
    });
  }

  @override
  void dispose() {
    _stopSessionListener();
    _request?.cancel();
    // 销毁前主动清除 API Key 输入文本，缩短明文在内存中的驻留窗口。
    _key.clear();
    _key.dispose();
    _model.dispose();
    super.dispose();
  }

  /// 将服务端返回的配置同步回表单状态，若原预设已下线则回退默认服务并清空密钥框。
  void _restore(AiUserProviderSettings settings) {
    final config = settings.config;
    _settings = settings;
    _preset =
        config != null &&
            settings.presets.any((preset) => preset.id == config.preset)
        ? config.preset
        : AiProviderPresetId.defaultService;
    _model.text = config?.model ?? '';
    _enabled = config?.enabled ?? false;
    _key.clear();
  }

  /// 统一执行加载、保存、测试连通与移除操作，并通过 `CancelToken` 防重入与防过期写回。
  Future<void> _run(_Action action) async {
    if (!_current ||
        _request != null ||
        (action == _Action.save && !_canSave) ||
        (action == _Action.test && !_canTest) ||
        (action == _Action.remove && _settings?.config == null)) {
      return;
    }
    final cancel = CancelToken();
    bool current() =>
        _current && identical(_request, cancel) && !cancel.isCancelled;
    final apiKey = action == _Action.save && _key.text.isNotEmpty
        ? _key.text
        : null;
    setState(() {
      _request = cancel;
      _notice = null;
      // 保存或移除请求发出前立即清空输入框中的明文 Key。
      if (action == _Action.save || action == _Action.remove) _key.clear();
    });
    try {
      switch (action) {
        case _Action.load:
          final settings = await _api.getSettings(cancel);
          if (current()) setState(() => _restore(settings));
        case _Action.save:
          final settings = await _api.saveSettings(
            preset: _preset,
            model: _model.text.trim(),
            enabled: _enabled,
            apiKey: apiKey,
            cancel: cancel,
          );
          if (!current()) return;
          setState(() {
            _restore(settings);
            _notice = 'saved';
          });
          // 配置落盘后失效全局 AI 可用性缓存，使对话入口及时感知新状态。
          ref.invalidate(aiAvailabilityProvider);
        case _Action.test:
          await _api.testConnection(cancel);
          if (current()) setState(() => _notice = 'verified');
        case _Action.remove:
          final settings = _settings!;
          await _api.removeConnection(cancel);
          if (!current()) return;
          setState(() {
            _restore((
              setupAvailable: settings.setupAvailable,
              presets: settings.presets,
              config: null,
            ));
            _notice = 'removed';
          });
          ref.invalidate(aiAvailabilityProvider);
      }
    } catch (_) {
      if (current()) setState(() => _notice = '${action.name}Failed');
    } finally {
      if (current()) setState(() => _request = null);
    }
  }

  /// 弹出二次确认对话框，用户确认后触发移除服务商绑定。
  Future<void> _confirmRemoval() async {
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(l10n.t('ai.provider.removeTitle')),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(l10n.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            child: Text(l10n.t('ai.provider.confirmRemove')),
          ),
        ],
      ),
    );
    if (confirmed == true) await _run(_Action.remove);
  }

  /// 表单字段编辑后清除旧状态提示并触发重建以刷新按钮校验态。
  void _edit() => setState(() => _notice = null);

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final settings = _settings;
    return Scaffold(
      appBar: AppBar(
        title: Text(l10n.t('ai.provider.title')),
        actions: [
          if (!_expired && settings != null)
            IconButton(
              onPressed: _request != null ? null : () => _run(_Action.load),
              tooltip: l10n.t('common.refresh'),
              icon: const Icon(Icons.refresh),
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
              Text(l10n.t('ai.provider.scope')),
              const SizedBox(height: 16),
              if (_expired)
                Text(l10n.t('settings.session_changed'))
              else if (settings != null)
                ..._form(l10n, settings),
              if (_request != null ||
                  (!_expired && settings == null && _notice == null))
                const LinearProgressIndicator(),
              if (_notice case final notice?) ...[
                const SizedBox(height: 12),
                Semantics(
                  liveRegion: true,
                  child: Text(l10n.t('ai.provider.$notice')),
                ),
                if (settings == null)
                  Align(
                    alignment: Alignment.centerLeft,
                    child: TextButton(
                      onPressed: () => _run(_Action.load),
                      child: Text(l10n.t('common.retry')),
                    ),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  /// 构建服务商预设、端点展示、模型/密钥输入、启用开关与操作按钮表单区。
  List<Widget> _form(AppLocalizations l10n, AiUserProviderSettings settings) {
    final selected = settings.presets.firstWhere(
      (preset) => preset.id == _preset,
    );
    return [
      if (!settings.setupAvailable) ...[
        Text(l10n.t('ai.provider.unavailable')),
        const SizedBox(height: 12),
      ],
      if (settings.config?.reconnectRequired == true) ...[
        Text(l10n.t('ai.provider.reconnect')),
        const SizedBox(height: 12),
      ],
      InputDecorator(
        decoration: InputDecoration(labelText: l10n.t('ai.provider.preset')),
        child: DropdownButtonHideUnderline(
          child: DropdownButton<AiProviderPresetId>(
            isExpanded: true,
            isDense: true,
            value: _preset,
            items: [
              for (final preset in settings.presets)
                DropdownMenuItem(
                  value: preset.id,
                  child: Text(l10n.t('ai.provider.preset.${preset.id.id}')),
                ),
            ],
            onChanged: !_canEdit
                ? null
                : (preset) {
                    if (preset == null || preset == _preset) return;
                    // 更换服务商预设时清空旧密钥输入，避免误将上一服务商密钥提交到新端点。
                    setState(() {
                      _preset = preset;
                      _key.clear();
                      _notice = null;
                    });
                  },
          ),
        ),
      ),
      const SizedBox(height: 8),
      Text(l10n.t('ai.provider.address')),
      SelectableText(selected.baseUrl),
      const SizedBox(height: 16),
      TextField(
        key: const Key('ai-provider-model'),
        controller: _model,
        enabled: _canEdit,
        autocorrect: false,
        enableSuggestions: false,
        decoration: InputDecoration(
          labelText: l10n.t('ai.provider.model'),
          errorText:
              _model.text.trim().isNotEmpty &&
                  !AiUserProviderApi.validModel(_model.text.trim())
              ? l10n.t('ai.provider.invalidModel')
              : null,
        ),
        onChanged: (_) => _edit(),
      ),
      const SizedBox(height: 12),
      TextField(
        key: const Key('ai-provider-api-key'),
        controller: _key,
        enabled: _canEdit,
        obscureText: true,
        autocorrect: false,
        enableSuggestions: false,
        enableIMEPersonalizedLearning: false,
        decoration: InputDecoration(
          labelText: l10n.t('ai.provider.key'),
          helperText: l10n.t(
            _needsKey ? 'ai.provider.enterKey' : 'ai.provider.keepKey',
          ),
          errorText:
              _key.text.isNotEmpty && !AiUserProviderApi.validKey(_key.text)
              ? l10n.t('ai.provider.invalidKey')
              : null,
        ),
        onChanged: (_) => _edit(),
      ),
      SwitchListTile(
        contentPadding: EdgeInsets.zero,
        title: Text(l10n.t('ai.provider.enable')),
        value: _enabled,
        onChanged: !_canEdit
            ? null
            : (value) => setState(() {
                _enabled = value;
                _notice = null;
              }),
      ),
      const SizedBox(height: 8),
      Wrap(
        spacing: 8,
        runSpacing: 8,
        children: [
          FilledButton(
            onPressed: _canSave ? () => _run(_Action.save) : null,
            child: Text(l10n.t('common.save')),
          ),
          OutlinedButton(
            onPressed: _canTest ? () => _run(_Action.test) : null,
            child: Text(l10n.t('ai.provider.test')),
          ),
          if (settings.config != null)
            TextButton(
              onPressed: _request != null ? null : _confirmRemoval,
              child: Text(l10n.t('ai.provider.remove')),
            ),
        ],
      ),
    ];
  }
}
