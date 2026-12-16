// 全局聚合搜索 HTTP 接口封装，向 `/api/v2/search` 查询帖子、用户、群组与标签四类内容及游标分页。
// 通过 `ApiClient.request` 的 `validateSuccessEnvelope` 钩子直接解析完整信封（含 `meta.next_cursor`），
// 严格保持当前认证身份与翻页游标语义，避免错误重试时意外降级为匿名搜索或重复记录首页搜索历史。

import '../../../core/network/api_client.dart';
import '../domain/global_search_page.dart';

/// 全局搜索 REST 客户端，固定每页请求 20 条跨分节结果。
class GlobalSearchApi {
  /// 使用共享 `ApiClient` 构造全局搜索接口客户端。
  const GlobalSearchApi(this._client);

  final ApiClient _client;

  /// 执行关键词全局搜索；`cursor` 为空时拉取首页并由服务端记录已登录用户的搜索历史，非空时拉取后续页。
  Future<GlobalSearchPage> search(String query, {String? cursor}) async {
    // 首页查询会记录已登录用户的搜索历史；出错时绝不回退为匿名请求，也不将翻页续传退化为重新搜索首页
    // First pages also record authenticated history. Never fall back to a guest
    // request or turn a continuation into a fresh search after an error.
    const limit = 20;
    late GlobalSearchPage page;
    await _client.request<void>(
      '/api/v2/search',
      query: {'q': query, 'type': 'all', 'limit': limit, 'cursor': ?cursor},
      // 在完整响应信封上执行严格解析，以便同时校验 `data.sections/counts` 与 `meta.limit/next_cursor`
      validateSuccessEnvelope: (value) {
        page = GlobalSearchPage.fromEnvelope(value, limit: limit);
      },
      decode: (_) {},
    );
    return page;
  }
}
