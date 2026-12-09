import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b31_client_api.dart';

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
  final _endpointController = TextEditingController();
  final _p256dhController = TextEditingController();
  final _authController = TextEditingController();
  final _quietStartController = TextEditingController();
  final _quietEndController = TextEditingController();
  final _timezoneController = TextEditingController();

  B31NotificationPreferences? _prefs;
  List<B31PushSubscription> _subs = const [];
  bool _loading = true;
  bool _saving = false;
  bool _unavailable = false;
  String? _errorText;
  int _reqId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _endpointController.dispose();
    _p256dhController.dispose();
    _authController.dispose();
    _quietStartController.dispose();
    _quietEndController.dispose();
    _timezoneController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final req = ++_reqId;
    setState(() {
      _loading = true;
      _unavailable = false;
      _errorText = null;
    });
    try {
      final api = ref.read(b31ClientApiProvider);
      final prefs = await api.getNotificationPreferences();
      final subs = await api.listPushSubscriptions();
      if (!mounted || req != _reqId) return;
      _quietStartController.text = prefs.quietStart;
      _quietEndController.text = prefs.quietEnd;
      _timezoneController.text = prefs.timezone;
      setState(() {
        _prefs = prefs;
        _subs = subs;
      });
    } catch (e) {
      if (!mounted || req != _reqId) return;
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
      if (mounted && req == _reqId) setState(() => _loading = false);
    }
  }

  Future<void> _patch(Map<String, dynamic> patch) async {
    if (_saving) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _saving = true);
    try {
      final updated = await ref
          .read(b31ClientApiProvider)
          .updateNotificationPreferences(patch);
      if (!mounted) return;
      setState(() => _prefs = updated);
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(context, l10n.t('b31.push.save_failed')),
      );
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _registerSubscription() async {
    final l10n = AppLocalizations.of(context);
    try {
      final created = await ref
          .read(b31ClientApiProvider)
          .upsertPushSubscription(
            endpoint: _endpointController.text.trim(),
            p256dh: _p256dhController.text.trim(),
            auth: _authController.text.trim(),
          );
      if (!mounted) return;
      _endpointController.clear();
      _p256dhController.clear();
      _authController.clear();
      setState(() {
        _subs = [created, ..._subs.where((s) => s.id != created.id)];
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(
          context,
          e is ArgumentError || B31ClientApi.isValidationError(e)
              ? l10n.t('b31.push.invalid_subscription')
              : l10n.t('b31.push.save_failed'),
        ),
      );
    }
  }

  Future<void> _deleteSubscription(String id) async {
    try {
      await ref.read(b31ClientApiProvider).deletePushSubscription(id);
      if (!mounted) return;
      setState(() => _subs = _subs.where((s) => s.id != id).toList());
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(
          context,
          AppLocalizations.of(context).t('b31.push.delete_failed'),
        ),
      );
    }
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
              child: _loading && _prefs == null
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
                        ],
                        const Divider(height: 24),
                        Text(
                          '${l10n.t('b31.push.subscriptions')} (${_subs.length}/$b31MaxPushSubscriptions)',
                          style: theme.textTheme.labelLarge,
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
                                  sub.endpoint,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                trailing: IconButton(
                                  onPressed: () =>
                                      unawaited(_deleteSubscription(sub.id)),
                                  icon: const Icon(Icons.delete_outline),
                                ),
                              ),
                            ),
                          ),
                        TextField(
                          key: const Key('b31-push-endpoint'),
                          controller: _endpointController,
                          decoration: InputDecoration(
                            labelText: l10n.t('b31.push.endpoint_label'),
                            isDense: true,
                            border: const OutlineInputBorder(),
                          ),
                        ),
                        const SizedBox(height: 8),
                        TextField(
                          key: const Key('b31-push-p256dh'),
                          controller: _p256dhController,
                          decoration: const InputDecoration(
                            labelText: 'p256dh (Base64URL)',
                            isDense: true,
                            border: OutlineInputBorder(),
                          ),
                        ),
                        const SizedBox(height: 8),
                        TextField(
                          key: const Key('b31-push-auth'),
                          controller: _authController,
                          decoration: const InputDecoration(
                            labelText: 'auth (Base64URL)',
                            isDense: true,
                            border: OutlineInputBorder(),
                          ),
                        ),
                        const SizedBox(height: 8),
                        Align(
                          alignment: Alignment.centerRight,
                          child: OutlinedButton(
                            key: const Key('b31-push-register'),
                            onPressed: _registerSubscription,
                            child: Text(l10n.t('b31.push.register')),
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
