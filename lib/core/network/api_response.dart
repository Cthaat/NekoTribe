// 后端 API v2 统一响应信封与分页结果的数据模型。
// 由 `ApiClient` 在解包 HTTP 响应后构造，向上层仓库提供强类型的业务数据与分页元信息。

/// 列表/游标接口返回的分页元信息。
class ApiMeta {
  const ApiMeta({
    this.page,
    this.pageSize,
    this.total,
    this.hasNext,
    this.limit,
  });

  /// 当前页码（从 1 开始）。
  final int? page;

  /// 当前页请求的每页条数。
  final int? pageSize;

  /// 符合条件的总记录数。
  final int? total;

  /// 是否存在下一页可供继续翻页加载。
  final bool? hasNext;

  /// 游标或限流列表接口使用的单次返回条数上限。
  final int? limit;

  /// 从后端 JSON 对象解析分页元数据，兼容数值或数字字符串形式的整数字段。
  factory ApiMeta.fromJson(Map<String, dynamic> json) => ApiMeta(
    page: _toInt(json['page']),
    pageSize: _toInt(json['page_size']),
    total: _toInt(json['total']),
    hasNext: json['has_next'] as bool?,
    limit: _toInt(json['limit']),
  );

  /// 宽容解析整数字段，防止不同后端实现或网关将计数序列化为浮点或字符串时抛出类型错误。
  static int? _toInt(dynamic v) {
    if (v == null) return null;
    if (v is int) return v;
    if (v is num) return v.toInt();
    if (v is String) return int.tryParse(v);
    return null;
  }
}

/// 解包后的成功 API 响应载体，保留业务码、消息、解码后的数据及可选分页元数据。
class ApiResponse<T> {
  const ApiResponse({
    required this.code,
    required this.message,
    required this.data,
    this.meta,
  });

  /// 业务状态码（通常为 200 或 20000 段成功码）。
  final int code;

  /// 服务端返回的提示消息。
  final String message;

  /// 经过可选解码器转换后的业务数据载荷。
  final T data;

  /// 可选分页元信息。
  final ApiMeta? meta;
}

/// 分页列表查询结果，封装当前页条目并提供缺省回退的便捷分页属性。
class PagedResult<T> {
  const PagedResult({required this.items, this.meta});

  /// 当前页已解码的业务条目列表。
  final List<T> items;

  /// 服务端返回的分页元数据（无分页字段时为 `null`）。
  final ApiMeta? meta;

  /// 是否还有下一页，缺省视为无更多数据。
  bool get hasNext => meta?.hasNext ?? false;

  /// 当前页码，缺失元数据时默认回退为第 1 页。
  int get page => meta?.page ?? 1;

  /// 每页大小，缺失元数据时回退为当前页实际条目数。
  int get pageSize => meta?.pageSize ?? items.length;

  /// 总条目数，缺失元数据时回退为当前页实际条目数。
  int get total => meta?.total ?? items.length;
}
