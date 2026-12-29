import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../core/constants/storage_keys.dart';
import '../../l10n/generated/arb_localizations.dart';
import '../../l10n/generated/legacy_lookup.g.dart';

class LocaleController extends StateNotifier<Locale?> {
  LocaleController() : super(null) {
    _load();
  }

  Future<void> _load() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(StorageKeys.locale);
    if (raw == null || raw.isEmpty) return;
    final parts = raw.split('_');
    state = parts.length == 1 ? Locale(parts[0]) : Locale(parts[0], parts[1]);
  }

  Future<void> set(Locale? locale) async {
    state = locale;
    final prefs = await SharedPreferences.getInstance();
    if (locale == null) {
      await prefs.remove(StorageKeys.locale);
    } else {
      final v = locale.countryCode == null || locale.countryCode!.isEmpty
          ? locale.languageCode
          : '${locale.languageCode}_${locale.countryCode}';
      await prefs.setString(StorageKeys.locale, v);
    }
  }
}

final localeProvider = StateNotifierProvider<LocaleController, Locale?>(
  (ref) => LocaleController(),
);

class AppLocalizations {
  AppLocalizations(this.locale);

  final Locale locale;

  static const supported = [Locale('zh'), Locale('en')];

  static AppLocalizations of(BuildContext context) {
    final fallback = AppLocalizations(const Locale('zh'));
    return Localizations.of<AppLocalizations>(context, AppLocalizations) ??
        fallback;
  }

  // Keep t() synchronous, including direct construction outside a widget tree.
  static final _en = lookupArbLocalizations(const Locale('en'));
  static final _zh = lookupArbLocalizations(const Locale('zh'));

  String t(String key) =>
      lookupLegacyMessage(locale.languageCode == 'en' ? _en : _zh, key);
}

class AppLocalizationsDelegate extends LocalizationsDelegate<AppLocalizations> {
  const AppLocalizationsDelegate();

  @override
  bool isSupported(Locale locale) {
    return ArbLocalizations.delegate.isSupported(locale);
  }

  @override
  Future<AppLocalizations> load(Locale locale) async =>
      AppLocalizations(locale);

  @override
  bool shouldReload(AppLocalizationsDelegate old) => false;
}
