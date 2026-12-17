import '../../../core/network/api_client.dart';
import '../domain/global_search_page.dart';

class GlobalSearchApi {
  const GlobalSearchApi(this._client);

  final ApiClient _client;

  Future<GlobalSearchPage> search(String query, {String? cursor}) async {
    // First pages also record authenticated history. Never fall back to a guest
    // request or turn a continuation into a fresh search after an error.
    const limit = 20;
    late GlobalSearchPage page;
    await _client.request<void>(
      '/api/v2/search',
      query: {'q': query, 'type': 'all', 'limit': limit, 'cursor': ?cursor},
      validateSuccessEnvelope: (value) {
        page = GlobalSearchPage.fromEnvelope(value, limit: limit);
      },
      decode: (_) {},
    );
    return page;
  }

  Future<List<String>> getSearchHistory({int limit = 6}) async {
    return _client.requestData<List<String>>(
      '/api/v2/users/me/search-history',
      query: {'limit': limit},
      decode: (data) {
        if (data is! List) return const [];
        return data
            .whereType<Map>()
            .map((row) => (row['query'] ?? '').toString().trim())
            .where((q) => q.isNotEmpty)
            .take(limit)
            .toList(growable: false);
      },
    );
  }

  Future<void> deleteSearchHistory({String? query, bool clear = false}) async {
    await _client.request<void>(
      '/api/v2/users/me/search-history',
      method: 'DELETE',
      query: clear ? {'clear': 'true'} : {'q': query ?? ''},
      decode: (_) {},
    );
  }

  Future<List<String>> getSuggestions(String query, {int limit = 6}) async {
    final trimmed = query.trim();
    if (trimmed.isEmpty) return const [];
    return _client.requestData<List<String>>(
      '/api/v2/search/suggestions',
      query: {'q': trimmed, 'limit': limit},
      decode: (data) {
        if (data is! List) return const [];
        return data
            .whereType<Map>()
            .map((row) => (row['text'] ?? '').toString().trim())
            .where((t) => t.isNotEmpty)
            .take(limit)
            .toList(growable: false);
      },
    );
  }

  Future<List<({String term, int count})>> getTrending({
    String window = '24h',
    int limit = 6,
  }) async {
    return _client.requestData<List<({String term, int count})>>(
      '/api/v2/search/trending',
      query: {'window': window, 'limit': limit},
      decode: (data) {
        if (data is! List) return const [];
        return data
            .whereType<Map>()
            .map((row) {
              final term = (row['term'] ?? '').toString().trim();
              final count = int.tryParse('${row['count'] ?? 0}') ?? 0;
              return (term: term, count: count);
            })
            .where((entry) => entry.term.isNotEmpty)
            .take(limit)
            .toList(growable: false);
      },
    );
  }
}
