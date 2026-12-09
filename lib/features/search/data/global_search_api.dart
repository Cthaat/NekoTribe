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
}
