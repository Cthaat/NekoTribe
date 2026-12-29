import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/l10n/generated/arb_localizations.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';

import '../../../scripts/check_arb_l10n.dart' as arb;

void main() {
  test('ARB messages have matching keys, parameters and non-empty text', () {
    final catalog = arb.readCatalog();
    expect(catalog.length, greaterThanOrEqualTo(1707));
    arb.checkLookup(catalog);
  });

  test('every translated template round-trips as the exact UTF-8 bytes', () {
    final en = AppLocalizations(const Locale('en'));
    final zh = AppLocalizations(const Locale('zh'));
    for (final message in arb.readCatalog()) {
      expect(
        utf8.encode(en.t(message.key)),
        utf8.encode(message.en),
        reason: 'en ${message.key}',
      );
      expect(
        utf8.encode(zh.t(message.key)),
        utf8.encode(message.zh),
        reason: 'zh ${message.key}',
      );
    }
  });

  test('named parameters preserve translation-specific order and escaping', () {
    final en = AppLocalizations(const Locale('en', 'GB'));
    final zh = AppLocalizations(const Locale('zh', 'CN'));
    for (final l10n in [en, zh]) {
      final generated = lookupArbLocalizations(l10n.locale);
      final legacy = l10n
          .t('account.resources.quota_value')
          .replaceAll('{limit}', '50')
          .replaceAll('{used}', '17')
          .replaceAll('{seconds}', '30');
      expect(
        legacy,
        generated.accountResourcesQuotaValue(
          limit: '50',
          used: '17',
          seconds: '30',
        ),
      );
    }
    expect(en.t('auth.no_account'), "Don't have an account?");
    expect(en.t('pro_pricing.free.price'), r'$0');
    expect(zh.t('pro_pricing.free.price'), '¥0');
    expect(
      en.t('ai.skill.knowledge-answer'),
      isNot('ai.skill.knowledge-answer'),
    );
    expect(en.t('discover.recommended_groups'), 'Recommended groups');
    expect(zh.t('discover.recommended_groups'), '推荐群组');
    expect(en.t('command_palette.hint'), 'Search or jump to a page');
    expect(zh.t('command_palette.hint'), '搜索或跳转到页面');
  });

  test('sandbox parameters and social labels resolve in both locales', () {
    final en = AppLocalizations(const Locale('en'));
    final zh = AppLocalizations(const Locale('zh'));
    for (final l10n in [en, zh]) {
      final generated = lookupArbLocalizations(l10n.locale);
      expect(
        l10n.t('billing.sandbox.comparison').replaceAll('{seconds}', '60'),
        generated.billingSandboxComparison(seconds: '60'),
      );
      expect(
        l10n.t('billing.sandbox.cycle').replaceAll('{days}', '30'),
        generated.billingSandboxCycle(days: '30'),
      );
      expect(
        l10n.t('social.vnext2.profileCover'),
        generated.socialVnext2ProfileCover,
      );
      expect(l10n.t('social.vnext2.status'), generated.socialVnext2Status);
      expect(
        l10n.t('social.vnext2.addReaction'),
        generated.socialVnext2AddReaction,
      );
      expect(
        l10n.t('social.vnext2.undoReaction'),
        generated.socialVnext2UndoReaction,
      );
    }
  });

  test(
    'missing keys echo exactly and unsupported locales fall back to zh',
    () async {
      const delegate = AppLocalizationsDelegate();
      expect(AppLocalizations.supported, [
        const Locale('zh'),
        const Locale('en'),
      ]);
      expect(delegate.isSupported(const Locale('en', 'GB')), isTrue);
      expect(delegate.isSupported(const Locale('de')), isFalse);
      final fallback = await delegate.load(const Locale('de'));
      expect(fallback.locale, const Locale('de'));
      expect(fallback.t('common.close'), '关闭');
      for (final key in ['', 'unknown.key', 'commonClose', ' COMMON.CLOSE ']) {
        expect(fallback.t(key), key);
      }
    },
  );
}
