import 'dart:async';
import 'dart:math' as math;

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b31_client_api.dart';
import '../data/native_push.dart';

Future<void> showB31PushAndPrefsSheet({required BuildContext context}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => const B31PushAndPrefsSheet(),
  );
}

class B31PushAndPrefsSheet extends ConsumerStatefulWidget {
  const B31PushAndPrefsSheet({super.key});

  @override
  ConsumerState<B31PushAndPrefsSheet> createState() =>
      _B31PushAndPrefsSheetState();
}

class _B31PushAndPrefsSheetState extends ConsumerState<B31PushAndPrefsSheet> {
  final _session = CancelToken();
  late final VoidCallback _stopListening;
  final _quietStartController = TextEditingController();
  final _quietEndController = TextEditingController();
  final _timezoneController = TextEditingController();

  B31NotificationPreferences? _prefs;
  List<B31PushSubscription> _subs = const [];
  bool _loading = true;
  bool _saving = false;
  bool _unavailable = false;
  NativePushController? _native;
  String? _boundId;
  String? _errorText;
  bool get _active => mounted && !_session.isCancelled;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _stopListening = store.listenSessionChanges(_expire);
    if (store.isSessionChanging) {
      _session.cancel();
    } else {
      _native = ref.read(b31ClientApiProvider).nativePush;
      _boundId = _native?.binding?.id;
      _native?.addListener(_onNativeChange);
      unawaited(_load());
    }
  }

  void _onNativeChange() {
    if (!_active) return;
    final current = _native?.binding;
    setState(() {
      _subs = [
        for (final sub in _subs)
          if (sub.id != _boundId && sub.id != current?.id) sub,
        if (current != null && current.userId == _prefs?.userId) current,
      ];
      _boundId = current?.id;
    });
  }

  void _expire() {
    if (!_active) return;
    _session.cancel();
    _quietStartController.clear();
    _quietEndController.clear();
    _timezoneController.clear();
    setState(() {
      _prefs = null;
      _subs = const [];
    });
  }

  @override
  void dispose() {
    _stopListening();
    _native?.removeListener(_onNativeChange);
    _session.cancel();
    _quietStartController.dispose();
    _quietEndController.dispose();
    _timezoneController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final api = ref.read(b31ClientApiProvider);
      final prefs = await api.getNotificationPreferences(cancelToken: _session);
      if (!_active) return;
      final subs = await api.listPushSubscriptions(cancelToken: _session);
      if (!_active) return;
      if (prefs.userId <= 0 || subs.any((s) => s.userId != prefs.userId)) {
        throw StateError('Unexpected subscription owner');
      }
      _quietStartController.text = prefs.quietStart;
      _quietEndController.text = prefs.quietEnd;
      _timezoneController.text = prefs.timezone;
      setState(() {
        _prefs = prefs;
        _subs = subs;
      });
      if (_native != null) {
        _onNativeChange();
        if (_native!.value == NativePushStatus.idle || !prefs.pushEnabled) {
          _native!.applyPreferences(prefs);
        }
      }
    } catch (e) {
      if (!_active) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B31ClientApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b31.common.unavailable');
        } else {
          _errorText = l10n.t('b31.push.load_failed');
        }
      });
    } finally {
      if (_active) setState(() => _loading = false);
    }
  }

  Future<void> _patch(Map<String, dynamic> patch) async {
    if (!_active || _saving) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _saving = true);
    try {
      final updated = await ref
          .read(b31ClientApiProvider)
          .updateNotificationPreferences(patch, cancelToken: _session);
      if (!_active) return;
      if (updated.userId != _prefs?.userId) {
        throw StateError('Unexpected preferences owner');
      }
      setState(() => _prefs = updated);
      if (patch.containsKey('pushEnabled')) _native?.applyPreferences(updated);
    } catch (_) {
      if (!_active) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.push.save_failed')),
      );
    } finally {
      if (_active) setState(() => _saving = false);
    }
  }

  Future<void> _deleteSubscription(String id) async {
    if (!_active || _saving) return;
    setState(() => _saving = true);
    try {
      await ref
          .read(b31ClientApiProvider)
          .deletePushSubscription(id, cancelToken: _session);
      if (!_active) return;
      _native?.removed(id);
      setState(() => _subs = _subs.where((s) => s.id != id).toList());
    } catch (_) {
      if (!_active) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(
          context,
          AppLocalizations.of(context).t('b31.push.delete_failed'),
        ),
      );
    } finally {
      if (_active) setState(() => _saving = false);
    }
  }

  String _providerName(B31PushSubscription sub, AppLocalizations l10n) {
    if (sub.platform != PushPlatform.webPush) {
      return l10n.t('b31.push.native.${sub.platform.wire}');
    }
    final uri = Uri.tryParse(sub.endpoint);
    if (uri == null || uri.scheme != 'https' || uri.host.isEmpty) {
      return l10n.t('b31.push.unknown_provider');
    }
    return uri.host;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(600.0, MediaQuery.sizeOf(context).height * 0.8);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.notifications_active_outlined, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b31.push.title'),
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
            Expanded(
              child: _session.isCancelled
                  ? Center(
                      child: Text(
                        l10n.t('b31.push.session_changed'),
                        key: const Key('b31-push-expired'),
                        textAlign: TextAlign.center,
                      ),
                    )
                  : _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b31-push-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : ListView(
                      children: [
                        if (_prefs != null) ...[
                          SwitchListTile(
                            key: const Key('b31-pref-pushEnabled'),
                            dense: true,
                            title: Text(l10n.t('b31.push.channel_push')),
                            subtitle: _native == null ||
                                    !_prefs!.pushEnabled ||
                                    _native!.value == NativePushStatus.idle
                                ? null
                                : Text(
                                    l10n.t('b31.push.native.${_native!.value.name}'),
                                    key: const Key('b31-native-status'),
                                  ),
                            value: _prefs!.pushEnabled,
                            onChanged: _saving
                                ? null
                                : (v) => _patch({'pushEnabled': v}),
                          ),
                          SwitchListTile(
                            key: const Key('b31-pref-quietHoursEnabled'),
                            dense: true,
                            title: Text(l10n.t('b31.push.quiet_hours')),
                            value: _prefs!.quietHoursEnabled,
                            onChanged: _saving
                                ? null
                                : (v) => _patch({'quietHoursEnabled': v}),
                          ),
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 8),
                            child: Row(
                              children: [
                                Expanded(
                                  child: TextField(
                                    key: const Key('b31-quiet-start'),
                                    controller: _quietStartController,
                                    decoration: InputDecoration(
                                      labelText: l10n.t('b31.push.quiet_start'),
                                      isDense: true,
                                      border: const OutlineInputBorder(),
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: TextField(
                                    key: const Key('b31-quiet-end'),
                                    controller: _quietEndController,
                                    decoration: InputDecoration(
                                      labelText: l10n.t('b31.push.quiet_end'),
                                      isDense: true,
                                      border: const OutlineInputBorder(),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                          Row(
                            children: [
                              Expanded(
                                child: TextField(
                                  key: const Key('b31-quiet-tz'),
                                  controller: _timezoneController,
                                  decoration: InputDecoration(
                                    labelText: l10n.t('b31.push.timezone'),
                                    isDense: true,
                                    border: const OutlineInputBorder(),
                                  ),
                                ),
                              ),
                              const SizedBox(width: 8),
                              FilledButton(
                                key: const Key('b31-quiet-save'),
                                onPressed: _saving
                                    ? null
                                    : () => _patch({
                                        'quietStart':
                                            _quietStartController.text.trim(),
                                        'quietEnd':
                                            _quietEndController.text.trim(),
                                        'timezone':
                                            _timezoneController.text.trim(),
                                      }),
                                child: Text(l10n.t('common.save')),
                              ),
                            ],
                          ),
                          ExpansionTile(
                            key: const Key('b31-alert-categories'),
                            title: Text(l10n.t('b31.push.categories')),
                            children: [
                              for (final entry in <String, bool>{
                                'mentions': _prefs!.mentions,
                                'replies': _prefs!.replies,
                                'likes': _prefs!.likes,
                                'follows': _prefs!.follows,
                                'directMessages': _prefs!.directMessages,
                                'groupEvents': _prefs!.groupEvents,
                              }.entries)
                                SwitchListTile(
                                  key: Key('b31-pref-${entry.key}'),
                                  dense: true,
                                  title: Text(l10n.t('b31.push.${entry.key}')),
                                  value: entry.value,
                                  onChanged: _saving
                                      ? null
                                      : (v) => _patch({entry.key: v}),
                                ),
                            ],
                          ),
                          Text(
                            l10n.t('b31.push.scope'),
                            style: theme.textTheme.bodySmall,
                          ),
                        ],
                        const Divider(height: 24),
                        Text(
                          '${l10n.t('b31.push.subscriptions')} (${_subs.length}/$b31MaxPushSubscriptions)',
                          style: theme.textTheme.labelLarge,
                        ),
                        const SizedBox(height: 8),
                        Text(
                          l10n.t('b31.push.browser_hint'),
                          style: theme.textTheme.bodySmall,
                        ),
                        const SizedBox(height: 8),
                        for (final sub in _subs)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: SurfaceCard(
                              radius: AppRadius.card,
                              padding: EdgeInsets.zero,
                              child: ListTile(
                                title: Text(
                                  _providerName(sub, l10n),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                subtitle: sub.platform == PushPlatform.webPush
                                    ? Text(sub.createdAt)
                                    : null,
                                trailing: IconButton(
                                  key: Key('b31-push-remove-${sub.id}'),
                                  tooltip: l10n.t('b31.push.remove'),
                                  onPressed: _saving
                                      ? null
                                      : () => _deleteSubscription(sub.id),
                                  icon: const Icon(Icons.delete_outline),
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
