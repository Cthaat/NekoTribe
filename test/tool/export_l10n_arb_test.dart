import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';

import '../../tool/export_l10n_arb.dart';

String _source(String zh, String en) =>
    "const _strings = {'zh': {$zh}, 'en': {$en}};";

Map<String, dynamic> _decode(List<int> bytes) =>
    jsonDecode(utf8.decode(bytes)) as Map<String, dynamic>;

void main() {
  test(
    'literal parser handles comments, multiline strings and Dart escapes',
    () {
      const input = r'''
// _strings = {};
const ignored = "_strings = {};";
static const Map<String, Map<String, String>> _strings =
  <String, Map<String, String>>{
    'zh': {
      /* nested /* comment */ */ 'a.b': '猫\t' '\u{1f431}\n{count} {name}',
      'raw': r"C:\Users\$user",
      'multi': """
line 1
line 2""",
    },
    "en": const <String, String>{
      "a.b": "Don't \"quote\" " /* adjacent */ '{name} {count}',
      'raw': 'C:\\Users\\\$user',
      'multi': 'don\'t \x24\u0030\r\n',
    }
  };
''';
      final files = Catalog.parse(input).encode();
      final zh = _decode(files['zh']!);
      final en = _decode(files['en']!);
      expect(zh['@@locale'], 'zh');
      expect(en['@@locale'], 'en');
      expect(zh['a.b'], '猫\t🐱\n{count} {name}');
      expect(en['a.b'], "Don't \"quote\" {name} {count}");
      expect(zh['raw'], r'C:\Users\$user');
      expect(en['raw'], zh['raw']);
      expect(zh['multi'], 'line 1\nline 2');
      expect(en['multi'], "don't \$0\r\n");
      expect(en['@a.b'], {
        'placeholders': {'count': {}, 'name': {}},
      });
    },
  );

  for (final (reason, zh, en) in [
    ('missing in en', "'k':'a','other':'b'", "'k':'a'"),
    ('missing in zh', "'k':'a'", "'k':'a','other':'b'"),
    ('duplicate keys', "'k':'a', 'k':'b'", "'k':'a'"),
    ('duplicate placeholder use', "'k':'{x}{x}'", "'k':'{x}'"),
    ('renamed placeholder', "'k':'{x}'", "'k':'{y}'"),
    ('unbalanced braces', "'k':'{x'", "'k':'{x'"),
    ('invalid unicode', r"'k':'\u{110000}'", "'k':'a'"),
    ('interpolation', r"'k':'$value'", "'k':'a'"),
    ('computed entries', "'k':loadMessage()", "'k':'a'"),
    ('reserved keys', "'@@locale':'bad'", "'@@locale':'bad'"),
    ('empty maps', '', ''),
  ]) {
    test('rejects $reason', () {
      expect(() => Catalog.parse(_source(zh, en)), throwsFormatException);
    });
  }

  test('Flutter IDs remain distinct and recover the exact input keys', () {
    const entries =
        "'a.b':'dot','a_2e_b':'underscore','a-b':'dash','class':'keyword'";
    final catalog = Catalog.parse(_source(entries, entries));
    final files = catalog.encode(flutterIds: true);
    final data = _decode(files['zh']!);
    final ids = data.keys.where((id) => !id.startsWith('@'));
    expect(ids, hasLength(4));
    for (final id in ids) {
      expect(id, matches(RegExp(r'^[a-z][a-zA-Z0-9_]*$')));
    }
    expect(
      {for (final id in ids) data['@$id']['x-originalKey']: data[id]},
      {'a.b': 'dot', 'a_2e_b': 'underscore', 'a-b': 'dash', 'class': 'keyword'},
    );
    expect(
      () => catalog.verify('zh', [...files['zh']!, 32], flutterIds: true),
      throwsFormatException,
    );
  });

  test('project ARBs export every legacy key and value deterministically', () {
    final catalog = Catalog.fromArb();
    final first = catalog.encode();
    expect(catalog.encode(), first);
    for (final lang in ['zh', 'en']) {
      final data = _decode(first[lang]!);
      final runtime = AppLocalizations(Locale(lang));
      for (final key in data.keys.where((key) => !key.startsWith('@'))) {
        expect(data[key], runtime.t(key), reason: '$lang.$key');
      }
      expect(data['@@locale'], lang);
      expect(data['common.search'], lang == 'zh' ? '搜索' : 'Search');
      expect(
        data['discover.recommended_groups'],
        lang == 'zh' ? '推荐群组' : 'Recommended groups',
      );
      expect(
        data['command_palette.hint'],
        lang == 'zh' ? '搜索或跳转到页面' : 'Search or jump to a page',
      );
      expect(data['@post.markdown.bytes']['placeholders'], {
        'used': {},
        'maximum': {},
      });
    }
  });
}
