class ApiException implements Exception {
  ApiException({
    required this.code,
    required String message,
    this.statusCode,
    this.retryAfterSeconds,
    String? requestId,
  }) : requestId = _validId(requestId),
       message = _safeMessage(message);

  final int code;
  final String message;
  final int? statusCode;
  final int? retryAfterSeconds;
  final String? requestId;

  // contracts/requirements/observability.json. Never join repeated headers.
  static final _idPattern = RegExp(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$');
  static final _sensitive = RegExp(
    r'bearer|cookie|token|authorization|private[ _-]?key|password|secret|'
    r'eyJ[\w-]+\.[\w-]+\.|(?:^|[^a-z0-9])(?:sk|ghp)[_-]',
    caseSensitive: false,
  );

  static String? _validId(String? value) =>
      value != null &&
          value.length <= 64 &&
          _idPattern.hasMatch(value) &&
          !_sensitive.hasMatch(value)
      ? value
      : null;

  static String? responseId(Map<String, List<String>>? headers) {
    if (headers == null) return null;
    String? id;
    for (final entry in headers.entries) {
      if (entry.key.toLowerCase() != 'x-request-id') continue;
      if (id != null || entry.value.length != 1) return null;
      id = entry.value.single;
    }
    return _validId(id);
  }

  static String _safeMessage(String value) {
    if (value.length > 240 ||
        _sensitive.hasMatch(value) ||
        RegExp(r'[\r\n]|[a-zA-Z0-9_+/=-]{32,}').hasMatch(value)) {
      return 'Request failed';
    }
    return value;
  }

  String feedbackSummary() => [
    'code=$code',
    if (statusCode != null) 'status=$statusCode',
    if (requestId != null) 'X-Request-Id=$requestId',
  ].join(' ');

  bool get isUnauthorized => statusCode == 401 || code == 40101;
  bool get isForbidden => statusCode == 403 || code == 40301;
  bool get isNotFound => statusCode == 404 || code == 40401;
  bool get isValidation => statusCode == 422 || code == 42201;
  bool get isBadRequest => statusCode == 400 || code == 40001;

  @override
  String toString() => 'ApiException(${feedbackSummary()})';
}
