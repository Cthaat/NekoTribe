enum SearchSection { posts, users, groups, tags }

typedef SearchLabelPart = ({String text, bool matched});

class SearchHit {
  const SearchHit(this.id, this.parts);

  final String id;
  final List<SearchLabelPart> parts;

  factory SearchHit.fromJson(Object? value, SearchSection section) {
    if (value
        case {
          'id': String id,
          'label': String label,
          'highlights': List<Object?> highlights,
        }
        when id.isNotEmpty &&
            (section == SearchSection.tags ||
                RegExp(r'^[1-9][0-9]*$').hasMatch(id))) {
      final scalars = label.runes.toList();
      final parts = <SearchLabelPart>[];
      var offset = 0;
      for (final range in highlights) {
        if (range case {
          'start': int start,
          'end': int end,
        } when offset <= start && start < end && end <= scalars.length) {
          if (start > offset) {
            parts.add((
              text: String.fromCharCodes(scalars, offset, start),
              matched: false,
            ));
          }
          parts.add((
            text: String.fromCharCodes(scalars, start, end),
            matched: true,
          ));
          offset = end;
        } else {
          throw const FormatException('Invalid search highlight');
        }
      }
      if (offset < scalars.length) {
        parts.add((
          text: String.fromCharCodes(scalars, offset),
          matched: false,
        ));
      }
      return SearchHit(id, parts);
    }
    throw const FormatException('Invalid search hit');
  }
}

class GlobalSearchPage {
  const GlobalSearchPage(this.sections, this.counts, this.nextCursor);

  final Map<SearchSection, List<SearchHit>> sections;
  final Map<SearchSection, int> counts;
  final String? nextCursor;

  factory GlobalSearchPage.fromEnvelope(Object? value, {required int limit}) {
    if (value
        case {
          'code': 200,
          'message': String(),
          'data': {
            'sections': Map<String, Object?> rows,
            'counts': Map<String, Object?> totals,
          },
          'meta': {'limit': int size, 'next_cursor': final cursor},
        }
        when size == limit &&
            (cursor == null ||
                (cursor is String &&
                    cursor.isNotEmpty &&
                    cursor.length <= 2048))) {
      final sections = <SearchSection, List<SearchHit>>{};
      final counts = <SearchSection, int>{};
      for (final section in SearchSection.values) {
        final items = rows[section.name];
        final count = totals[section.name];
        if (items is! List<Object?> || count is! int || count < items.length) {
          throw const FormatException('Invalid search section');
        }
        sections[section] = [
          for (final item in items) SearchHit.fromJson(item, section),
        ];
        counts[section] = count;
      }
      return GlobalSearchPage(sections, counts, cursor as String?);
    }
    throw const FormatException('Invalid search response');
  }
}
