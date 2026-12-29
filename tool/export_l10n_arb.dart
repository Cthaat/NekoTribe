// dart run tool/export_l10n_arb.dart --check [--input path]
// dart run tool/export_l10n_arb.dart --out-dir dir [--input path] [--flutter-ids]
//
// Read the project ARBs by default. --input accepts a legacy Dart literal map.
// Export with legacy keys or use --flutter-ids for reversible Dart-safe names.
import 'dart:convert';
import 'dart:io';

import '../scripts/check_arb_l10n.dart' as arb;

const _usage =
    'Usage: dart run tool/export_l10n_arb.dart '
    '(--check | --out-dir DIR) [--input FILE] [--flutter-ids]';

void main(List<String> args) {
  try {
    String? input;
    String? outDir;
    var check = false;
    var flutterIds = false;
    for (var i = 0; i < args.length; i++) {
      String argument() {
        if (++i == args.length || args[i].isEmpty || args[i].startsWith('--')) {
          throw const FormatException(_usage);
        }
        return args[i];
      }

      switch (args[i]) {
        case '--input':
          input = argument();
        case '--check':
          check = true;
        case '--flutter-ids':
          flutterIds = true;
        case '--out-dir':
          outDir = argument();
        case '--help':
          stdout.writeln(_usage);
          return;
        default:
          throw const FormatException(_usage);
      }
    }
    if (check == (outDir != null)) throw const FormatException(_usage);
    final catalog = input == null
        ? Catalog.fromArb()
        : Catalog.parse(File(input).readAsStringSync());
    final files = catalog.encode(flutterIds: flutterIds);
    if (outDir != null) {
      final dir = Directory(outDir)..createSync(recursive: true);
      if (FileSystemEntity.identicalSync(dir.path, 'lib/l10n')) {
        throw const FormatException(
          'Choose an output directory outside lib/l10n.',
        );
      }
      for (final entry in files.entries) {
        final file = File.fromUri(dir.uri.resolve('app_${entry.key}.arb'));
        file.writeAsBytesSync(entry.value, flush: true);
        catalog.verify(
          entry.key,
          file.readAsBytesSync(),
          flutterIds: flutterIds,
        );
      }
    }
    stdout.writeln(
      '${catalog.summary} UTF-8 round trip OK (${check ? 'memory' : outDir}).',
    );
  } on FormatException catch (error) {
    stderr.writeln(error);
    exitCode = 1;
  } on FileSystemException catch (error) {
    stderr.writeln(error);
    exitCode = 1;
  }
}

typedef _Messages = Map<String, String>;

class Catalog {
  Catalog._(this._tables, this._parameters);

  final Map<String, _Messages> _tables;
  final Map<String, List<String>> _parameters;

  factory Catalog.fromArb() {
    final messages = arb.readCatalog();
    arb.checkLookup(messages);
    return Catalog._fromTables({
      'zh': {for (final m in messages) m.key: m.zh},
      'en': {for (final m in messages) m.key: m.en},
    });
  }

  factory Catalog.parse(String source) =>
      Catalog._fromTables(_LiteralReader(source).read());

  factory Catalog._fromTables(Map<String, _Messages> tables) {
    final zh = tables['zh']!;
    final en = tables['en']!;
    final missingEn = zh.keys.toSet().difference(en.keys.toSet());
    final missingZh = en.keys.toSet().difference(zh.keys.toSet());
    if (missingEn.isNotEmpty || missingZh.isNotEmpty) {
      throw FormatException(
        'Missing from zh: $missingZh. Missing from en: $missingEn.',
      );
    }
    final parameters = <String, List<String>>{};
    final differences = <String>[];
    for (final key in zh.keys) {
      final left = _placeholders('zh.$key', zh[key]!);
      final right = _placeholders('en.$key', en[key]!);
      if (left.join(',') != right.join(',')) {
        differences.add('$key zh=$left en=$right');
      }
      if (left.isNotEmpty) parameters[key] = left;
    }
    if (differences.isNotEmpty) {
      throw FormatException('Placeholder mismatch: ${differences.join('\n')}');
    }
    return Catalog._(tables, parameters);
  }

  static final _parameter = RegExp(r'\{([a-zA-Z_][a-zA-Z_0-9]*)\}');
  static List<String> _placeholders(String key, String message) {
    final rest = message.replaceAll(_parameter, '');
    if (rest.contains('{') || rest.contains('}')) {
      throw FormatException('Malformed or unsupported placeholder in $key');
    }
    // Reordering in translation is fine. Dropping repeated uses is not.
    return _parameter.allMatches(message).map((m) => m[1]!).toList()..sort();
  }

  String get summary {
    final names = _parameters.values.expand((values) => values);
    return 'zh=${_tables['zh']!.length} en=${_tables['en']!.length} '
        'keyDiff=0 placeholderDiff=0 parameterizedKeys=${_parameters.length} '
        'occurrencesPerLocale=${names.length} uniqueNames=${names.toSet().length}.';
  }

  static String _id(String key) {
    // Escape underscores too, so a literal "_2e_" cannot collide with ".".
    final encoded = key.replaceAllMapped(
      RegExp('[^a-zA-Z0-9]'),
      (match) => '_${match[0]!.codeUnitAt(0).toRadixString(16)}_',
    );
    return 'msg_$encoded';
  }

  Map<String, Object> _arb(String language, bool flutterIds) {
    final result = <String, Object>{'@@locale': language};
    for (final entry in _tables[language]!.entries) {
      final key = entry.key;
      final id = flutterIds ? _id(key) : key;
      result[id] = entry.value;
      final names = _parameters[key];
      if (flutterIds || names != null) {
        result['@$id'] = <String, Object>{
          if (flutterIds) 'x-originalKey': key,
          if (names != null)
            'placeholders': {
              for (final name in names.toSet()) name: <String, Object>{},
            },
        };
      }
    }
    return result;
  }

  Map<String, List<int>> encode({bool flutterIds = false}) {
    const pretty = JsonEncoder.withIndent('  ');
    final result = <String, List<int>>{};
    for (final language in _tables.keys) {
      final bytes = utf8.encode(
        '${pretty.convert(_arb(language, flutterIds))}\n',
      );
      verify(language, bytes, flutterIds: flutterIds);
      result[language] = bytes;
    }
    return result;
  }

  // Compare canonical JSON bytes, then reconstruct and compare the original
  // strings separately so a lossy key conversion cannot validate itself.
  void verify(String language, List<int> bytes, {bool flutterIds = false}) {
    final decoded = jsonDecode(utf8.decode(bytes));
    final expected =
        '${const JsonEncoder.withIndent('  ').convert(_arb(language, flutterIds))}\n';
    if (decoded is! Map<String, dynamic> ||
        !_sameBytes(bytes, utf8.encode(expected))) {
      throw FormatException('$language ARB bytes changed');
    }
    final restored = <String, String>{};
    for (final id in decoded.keys.where((id) => !id.startsWith('@'))) {
      final key = flutterIds ? decoded['@$id']['x-originalKey'] as String : id;
      restored[key] = decoded[id] as String;
    }
    if (!_sameBytes(
      utf8.encode(jsonEncode(restored)),
      utf8.encode(jsonEncode(_tables[language])),
    )) {
      throw FormatException('$language keys or values changed on round trip');
    }
  }

  static bool _sameBytes(List<int> a, List<int> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }
}

/// Reads just the static literal map, rejecting expressions rather than
/// evaluating source or silently skipping entries on unsupported syntax.
class _LiteralReader {
  _LiteralReader(this.source);
  final String source;
  int pos = 0;

  static final _space = RegExp(r'\s+|//[^\r\n]*');
  static final _name = RegExp(r'[a-zA-Z_$][a-zA-Z0-9_$]*');
  static final _quote = RegExp(r'''r?(?:"{3}|'{3}|"|')''');
  static final _mapPrefix = RegExp(r'(?:const\b\s*)?(?:<[\s\w,<>]+>\s*)?\{');

  Never _fail(String why) => throw FormatException(why, source, pos);

  bool _take(String token) {
    if (!source.startsWith(token, pos)) return false;
    pos += token.length;
    return true;
  }

  void _skip() {
    while (pos < source.length) {
      final space = _space.matchAsPrefix(source, pos);
      if (space != null) {
        pos = space.end;
      } else if (_take('/*')) {
        var depth = 1;
        while (depth > 0) {
          if (pos >= source.length) _fail('Unterminated comment');
          if (_take('/*')) {
            depth++;
          } else if (_take('*/')) {
            depth--;
          } else {
            pos++;
          }
        }
      } else {
        break;
      }
    }
  }

  Map<String, _Messages> read() {
    while (pos < source.length) {
      _skip();
      final word = _name.matchAsPrefix(source, pos);
      if (_quote.matchAsPrefix(source, pos) != null) {
        _literal(discard: true);
      } else if (word != null) {
        pos = word.end;
        if (word[0] != '_strings') continue;
        _skip();
        if (!_take('=')) continue;
        final tables = _map(() => _map(_string));
        _skip();
        if (!_take(';')) _fail('Expected end of _strings declaration');
        for (final lang in ['zh', 'en']) {
          if (tables[lang]?.isNotEmpty != true) {
            _fail('Missing or empty $lang map');
          }
        }
        return {'zh': tables['zh']!, 'en': tables['en']!};
      } else {
        pos++;
      }
    }
    throw const FormatException('Missing _strings map');
  }

  Map<String, T> _map<T>(T Function() value) {
    _skip();
    final start = _mapPrefix.matchAsPrefix(source, pos);
    if (start == null) _fail('Expected a literal map');
    pos = start.end;
    final result = <String, T>{};
    while (true) {
      _skip();
      if (_take('}')) return result;
      final key = _string();
      if (key.isEmpty || key.startsWith('@')) _fail('Invalid ARB key "$key"');
      if (result.containsKey(key)) _fail('Duplicate key "$key"');
      if (!_take(':')) _fail('Expected colon after "$key"');
      result[key] = value();
      _skip();
      if (_take('}')) return result;
      if (!_take(',')) _fail('Expected comma after "$key"');
    }
  }

  String _string() {
    _skip();
    final value = StringBuffer();
    do {
      value.write(_literal());
      _skip();
    } while (_quote.matchAsPrefix(source, pos) != null);
    return value.toString();
  }

  String _literal({bool discard = false}) {
    final opening = _quote.matchAsPrefix(source, pos);
    if (opening == null) _fail('Expected a Dart string literal');
    final raw = opening[0]!.startsWith('r');
    final quote = opening[0]!.substring(raw ? 1 : 0);
    pos = opening.end;
    if (quote.length == 3) {
      final firstLine = RegExp(r'[ \t]*\r?\n').matchAsPrefix(source, pos);
      if (firstLine != null) pos = firstLine.end;
    }
    final value = StringBuffer();
    while (pos < source.length) {
      if (_take(quote)) return value.toString();
      final char = source[pos++];
      if (char == '\n' || char == '\r') {
        if (quote.length == 1) _fail('Unexpected line break');
        if (char == '\r') _take('\n');
        value.write('\n');
      } else if (!raw && char == '\\') {
        value.write(_escape());
      } else if (!raw && !discard && char == r'$') {
        _fail('Dart interpolation is not a literal translation');
      } else {
        value.write(char);
      }
    }
    _fail('Unterminated string');
  }

  String _escape() {
    if (pos >= source.length) _fail('Unterminated escape');
    final char = source[pos++];
    if (char == 'x' || char == 'u') {
      final braced = char == 'u' && _take('{');
      final digits = braced
          ? 6
          : char == 'x'
          ? 2
          : 4;
      final start = pos;
      if (braced) {
        while (pos < source.length &&
            source[pos] != '}' &&
            pos - start < digits) {
          pos++;
        }
      } else {
        pos += digits;
      }
      if (pos > source.length) _fail('Truncated escape');
      final hex = source.substring(start, pos);
      if (!RegExp(r'^[0-9a-fA-F]+$').hasMatch(hex) || (braced && !_take('}'))) {
        _fail('Invalid hexadecimal escape');
      }
      final code = int.parse(hex, radix: 16);
      if (code > 0x10ffff) _fail('Invalid Unicode code point');
      return String.fromCharCode(code);
    }
    return switch (char) {
      'n' => '\n',
      'r' => '\r',
      't' => '\t',
      'b' => '\b',
      'f' => '\f',
      'v' => '\v',
      '\n' || '\r' => _fail('Unexpected line break in escape'),
      _ => char,
    };
  }
}
