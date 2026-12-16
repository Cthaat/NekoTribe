// 全局搜索领域模型与严格信封反序列化器，定义分节类型、高亮文本片段及游标分页结果。
// 解析阶段严格校验服务端返回的 Unicode 标量高亮区间单调不重叠、各分节 ID 格式、计数下界与游标长度，
// 确保前端富文本高亮渲染与后续路由跳转不会因畸形响应越界崩溃。

/// 全局搜索聚合结果的四个固定分节类型（枚举名与服务端 JSON 键一一对应）。
enum SearchSection { posts, users, groups, tags }

/// 单条搜索命中标题切分后的片段记录：`matched` 为 true 时在 UI 中加粗高亮显示。
typedef SearchLabelPart = ({String text, bool matched});

/// 单条全局搜索命中项，保存实体标识与已按高亮区间切分好的标题片段列表。
class SearchHit {
  /// 构造搜索命中记录。
  const SearchHit(this.id, this.parts);

  /// 命中实体唯一标识（帖子/用户/群组为正整数字符串，标签为标签名文本）。
  final String id;

  /// 按 `highlights` 切分后的有序文本片段列表，可直接拼装为 `TextSpan`。
  final List<SearchLabelPart> parts;

  /// 严格校验单条命中 JSON 并按 Unicode 标量偏移（`runes`）将 `label` 切分为普通/高亮片段。
  factory SearchHit.fromJson(Object? value, SearchSection section) {
    // 非标签分节强制要求 ID 为正整数字符串，避免非法 ID 进入详情路由或 `int.parse` 抛异常
    if (value
        case {
          'id': String id,
          'label': String label,
          'highlights': List<Object?> highlights,
        }
        when id.isNotEmpty &&
            (section == SearchSection.tags ||
                RegExp(r'^[1-9][0-9]*$').hasMatch(id))) {
      // 以 Unicode 标量序列切片，正确处理包含代理对（如 Emoji）的多字节字符偏移
      final scalars = label.runes.toList();
      final parts = <SearchLabelPart>[];
      var offset = 0;
      for (final range in highlights) {
        // 要求每个高亮区间严格升序、非空且不越界，防止重叠区间重复渲染或索引越界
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

/// 单页全局搜索结果快照，包含全部分节命中列表、分节总计数及下一页游标。
class GlobalSearchPage {
  /// 构造全局搜索结果页。
  const GlobalSearchPage(this.sections, this.counts, this.nextCursor);

  /// 按分节归类的当前页命中条目。
  final Map<SearchSection, List<SearchHit>> sections;

  /// 各分节对应的服务端总命中数量（满足 `counts[s] >= sections[s].length`）。
  final Map<SearchSection, int> counts;

  /// 下一页分页游标；为 null 表示已无更多结果。
  final String? nextCursor;

  /// 校验 `/api/v2/search` 完整响应信封，核对 `code == 200`、`meta.limit` 匹配、游标长度与四分节完备性。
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
        // 每个分节必须同时提供列表与不小于当前页条数的合法整数计数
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
