// 媒体资源 REST API 客户端（数据层）。
// 提供媒体直传（文件/字节/流）、私有附件整包及 Range 分片下载、AI 图片描述生成、
// 替代文本（alt_text）更新与媒体删除接口，同时供 `B13MediaUploadApi` 作为本地回退通道复用。
// 关键不变量：所有私有下载强制校验 `application/octet-stream` 与精确字节范围，禁止跨路由重定向。

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:mime/mime.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';
import '../../posts/domain/post_models.dart';

/// AI 生成的图片描述结果记录：包含替代文本 `altText` 与去重后的话题标签列表 `tags`。
typedef ImageDescription = ({String altText, List<String> tags});

/// 媒体上传、下载、元数据更新与 AI 识图接口封装。
class MediaApi {
  MediaApi(this._client);

  final ApiClient _client;

  /// `alt_text` 允许的最大 UTF-8 字节长度。
  static const maxAltTextBytes = 500;

  /// 禁止出现在替代文本和标签中的控制字符及孤立 UTF-16 代理项。
  static final _invalidText = RegExp(
    r'[\u0000-\u001f\u007f\uD800-\uDFFF]',
    unicode: true,
  );

  /// 话题标签不允许包含 `#` 前缀或空白字符。
  static final _invalidTag = RegExp(r'[#\s]');

  /// 校验替代文本不含非法控制字符且 UTF-8 编码长度不超限。
  static bool validAltText(String value) =>
      !_invalidText.hasMatch(value) &&
      utf8.encode(value).length <= maxAltTextBytes;

  /// 判断媒体资产是否满足调用 AI 图片描述接口的前置条件（就绪态、4 MiB 以内的 JPEG/PNG/WebP）。
  static bool canDescribe(V2MediaAsset asset) =>
      _validId(asset.mediaId) &&
      asset.status == 'ready' &&
      asset.mediaType == 'image' &&
      const {
        'image/jpeg',
        'image/png',
        'image/webp',
      }.contains(asset.mimeType) &&
      asset.fileSize > 0 &&
      asset.fileSize <= 4 * 1024 * 1024;

  /// 校验媒体 ID 处于正整数且不超过 JS 安全整数上限（2^53 - 1）。
  static bool _validId(int value) => value > 0 && value <= 9007199254740991;

  /// 请求 AI 为指定图片生成替代文本与最多 5 个去重话题标签。
  ///
  /// 严格校验服务端返回字段数量、媒体 ID 一致性、文本合法性及每个标签的格式与唯一性。
  Future<ImageDescription> describeImage(
    int mediaId, {
    required String locale,
    required CancelToken cancelToken,
  }) {
    if (!_validId(mediaId) || (locale != 'zh' && locale != 'en')) {
      throw const FormatException('Invalid image description request');
    }
    return _client.requestData<ImageDescription>(
      ApiPaths.aiMediaDescribe,
      method: 'POST',
      data: {'media_id': mediaId, 'locale': locale},
      cancelToken: cancelToken,
      decode: (raw) {
        final data = toMap(raw);
        final text = data['alt_text'], tags = data['tags'];
        // 严格约束响应字段结构（仅允许 media_id / alt_text / tags 三项）防止协议漂移。
        if (data.length != 3 ||
            data['media_id'] is! int ||
            data['media_id'] != mediaId ||
            text is! String ||
            text.trim().isEmpty ||
            !validAltText(text) ||
            tags is! List ||
            tags.length > 5) {
          throw const FormatException('Invalid image description');
        }
        final topics = <String>{};
        for (final tag in tags) {
          // 标签须已去首尾空白、不超过 40 个 Unicode 码点、无非法字符且不重复。
          if (tag is! String ||
              tag.isEmpty ||
              tag.trim() != tag ||
              tag.runes.length > 40 ||
              _invalidText.hasMatch(tag) ||
              _invalidTag.hasMatch(tag) ||
              !topics.add(tag)) {
            throw const FormatException('Invalid image topic');
          }
        }
        return (altText: text.trim(), tags: List.unmodifiable(topics));
      },
    );
  }

  /// 更新或清空指定媒体的替代文本（空字符串在回执中应对应 `null`）。
  Future<String?> updateAltText(
    int mediaId,
    String altText, {
    required CancelToken cancelToken,
  }) {
    if (!_validId(mediaId) || !validAltText(altText)) {
      throw const FormatException('Invalid image alternate text');
    }
    final clean = altText.trim();
    final String? expected = clean.isEmpty ? null : clean;
    return _client.requestData<String?>(
      '${ApiPaths.media}/$mediaId',
      method: 'PATCH',
      data: {'alt_text': clean},
      cancelToken: cancelToken,
      decode: (raw) {
        final data = toMap(raw);
        if (data.length != 2 ||
            data['media_id'] is! int ||
            data['media_id'] != mediaId ||
            !data.containsKey('alt_text') ||
            data['alt_text'] != expected) {
          throw const FormatException('Invalid alternate text receipt');
        }
        return expected;
      },
    );
  }

  /// 通过本地文件路径以 `multipart/form-data` 方式上传媒体。
  Future<V2MediaAsset> uploadFile({
    required File file,
    String mediaType = 'image',
    String? altText,
    String? description,
    String? accessScope,
    CancelToken? cancelToken,
    void Function(int sent, int total)? onProgress,
  }) async {
    final mime = lookupMimeType(file.path) ?? 'application/octet-stream';
    final fileName = file.uri.pathSegments.last;
    final part = await MultipartFile.fromFile(
      file.path,
      filename: fileName,
      contentType: _parseContentType(mime),
    );
    return _upload(
      part,
      mediaType: mediaType,
      altText: altText,
      description: description,
      accessScope: accessScope,
      cancelToken: cancelToken,
      onProgress: onProgress,
    );
  }

  /// 通过内存字节以 `multipart/form-data` 方式上传媒体，缺省 MIME 时借助前 16 字节探测。
  Future<V2MediaAsset> uploadBytes({
    required Uint8List bytes,
    required String fileName,
    String mediaType = 'image',
    String? mimeType,
    String? altText,
    String? description,
    String? accessScope,
    CancelToken? cancelToken,
    void Function(int sent, int total)? onProgress,
  }) async {
    final mime =
        mimeType ??
        lookupMimeType(fileName, headerBytes: bytes.take(16).toList()) ??
        'application/octet-stream';
    return _upload(
      MultipartFile.fromBytes(
        bytes,
        filename: fileName,
        contentType: _parseContentType(mime),
      ),
      mediaType: mediaType,
      altText: altText,
      description: description,
      accessScope: accessScope,
      cancelToken: cancelToken,
      onProgress: onProgress,
    );
  }

  /// 以只读字节流方式上传媒体，消费每块数据前检查 `cancelToken` 以便及时中断读取。
  Future<V2MediaAsset> uploadStream({
    required Stream<List<int>> chunks,
    required int length,
    required String fileName,
    required String mediaType,
    String? altText,
    String? accessScope,
    CancelToken? cancelToken,
  }) {
    final mime = lookupMimeType(fileName) ?? 'application/octet-stream';
    Stream<List<int>> readChunks() async* {
      await for (final chunk in chunks) {
        final error = cancelToken?.cancelError;
        if (error != null) throw error;
        yield chunk;
      }
    }

    return _upload(
      MultipartFile.fromStream(
        readChunks,
        length,
        filename: fileName,
        contentType: _parseContentType(mime),
      ),
      mediaType: mediaType,
      altText: altText,
      accessScope: accessScope,
      cancelToken: cancelToken,
    );
  }

  /// 执行底层 multipart POST 上传并校验响应信封及公私路由边界。
  ///
  /// 当 `accessScope` 为 `chat` 或 `post` 时走私有上传端点并禁用重定向；
  /// 401 状态转为 40101 异常提示上层重新发起带新凭证的上传（表单流不可重放）。
  Future<V2MediaAsset> _upload(
    MultipartFile file, {
    required String mediaType,
    String? altText,
    String? description,
    String? accessScope,
    CancelToken? cancelToken,
    ProgressCallback? onProgress,
  }) async {
    final isPrivate = accessScope == 'chat' || accessScope == 'post';
    if (!isPrivate && accessScope != null && accessScope != 'public') {
      throw ArgumentError.value(accessScope, 'accessScope');
    }
    final form = FormData.fromMap({
      'file': file,
      'media_type': mediaType,
      if (altText != null) 'alt_text': altText,
      if (description != null) 'description': description,
      if (accessScope != null) 'access_scope': accessScope,
    });
    final res = await _client.raw.post<dynamic>(
      isPrivate ? ApiPaths.privateMediaUpload : ApiPaths.media,
      data: form,
      options: isPrivate ? Options(followRedirects: false) : null,
      onSendProgress: onProgress,
      cancelToken: cancelToken,
    );
    final body = res.data;
    final status = res.statusCode ?? 0;
    if (status == 401) {
      // multipart 请求体可能已消费完毕，不能依赖透明重试，要求调用方重建请求。
      throw ApiException(
        code: 40101,
        message: 'Upload requires a fresh request',
        statusCode: status,
      );
    }
    if (status < 200 || status >= 300) {
      throw Exception('media upload failed: $status');
    }
    if (status != 200 ||
        body is! Map<String, Object?> ||
        body['code'] != 200 ||
        body['message'] != 'media uploaded' ||
        !body.containsKey('meta') ||
        body['meta'] != null) {
      throw const FormatException('Invalid uploaded attachment');
    }
    final data = toMap(body['data']);
    final id = data['media_id'];
    final url = data['public_url'];
    if (id is! int ||
        id <= 0 ||
        id > 9007199254740991 ||
        data['status'] != 'ready' ||
        url is! String ||
        url.trim().isEmpty) {
      throw const FormatException('Invalid uploaded attachment');
    }
    final asset = V2MediaAsset.fromJson(data);
    // 校验返回资产的访问路径与请求的公私作用域匹配，防止私有附件泄漏缩略图或公开路径。
    if (isPrivate
        ? asset.privateContentPath == null ||
              !data.containsKey('thumbnail_url') ||
              data['thumbnail_url'] != null
        : asset.usesContentRoute) {
      throw const FormatException('Invalid uploaded attachment');
    }
    return asset;
  }

  /// 整包下载私有附件（适用于移动端系统保存面板等需要完整字节数组的场景）。
  Future<Uint8List> downloadPrivate(
    V2MediaAsset asset, {
    required CancelToken cancelToken,
  }) async {
    final path = asset.privateContentPath;
    if (path == null) throw const FormatException('Invalid attachment path');
    final response = await _client.raw.get<Uint8List>(
      path,
      options: Options(
        responseType: ResponseType.bytes,
        followRedirects: false,
        headers: {'Accept': 'application/octet-stream, */*'},
      ),
      cancelToken: cancelToken,
    );
    final bytes = response.data;
    if (response.statusCode != 200 ||
        bytes == null ||
        !_isAttachment(response.headers)) {
      throw ApiException(
        code: response.statusCode ?? 0,
        statusCode: response.statusCode,
        message: 'Attachment download failed',
      );
    }
    return bytes;
  }

  /// 按 4 MiB 分块流式下载私有附件，降低大附件保存时的内存峰值。
  ///
  /// 先发起 HEAD 请求确认精确总长度与 `application/octet-stream` 类型，再逐段发起 `Range` 206 请求，
  /// 并校验 `Content-Range` 与实时接收字节数，防止服务端返回超长载荷。
  Stream<Uint8List> downloadPrivateParts(
    V2MediaAsset asset, {
    required CancelToken cancelToken,
  }) async* {
    final path = asset.privateContentPath;
    if (path == null) throw const FormatException('Invalid attachment path');
    // 先探测总字节数并校验响应类型，避免后续分片区间越界或写入非附件响应体。
    final metadata = await _client.raw.head<Uint8List>(
      path,
      options: _attachmentOptions(200),
      cancelToken: cancelToken,
    );
    final size = int.tryParse(
      metadata.headers.value(Headers.contentLengthHeader) ?? '',
      radix: 10,
    );
    if (size == null || size < 0 || !_isAttachment(metadata.headers)) {
      throw const FormatException('Invalid attachment metadata');
    }

    const partSize = 4 * 1024 * 1024;
    for (var start = 0; start < size; start += partSize) {
      if (cancelToken.isCancelled) throw cancelToken.cancelError!;
      final length = size - start < partSize ? size - start : partSize;
      final end = start + length - 1;
      final range = await _client.raw.get<Uint8List>(
        path,
        options: _attachmentOptions(206, range: 'bytes=$start-$end'),
        cancelToken: cancelToken,
        onReceiveProgress: (received, total) {
          // 防御性熔断：一旦实际接收量或声明总量超过请求分片长度立即取消。
          if (received > length || total > length) {
            cancelToken.cancel('Attachment part exceeds the requested range');
          }
        },
      );
      final bytes = range.data;
      if (bytes == null ||
          bytes.length != length ||
          !_isAttachment(range.headers) ||
          range.headers.value('content-range') != 'bytes $start-$end/$size') {
        throw const FormatException('Invalid attachment range');
      }
      yield bytes;
    }
  }

  /// 构造私有附件下载请求选项：强制二进制接收、禁用重定向并锁定预期 HTTP 状态码。
  Options _attachmentOptions(int status, {String? range}) => Options(
    responseType: ResponseType.bytes,
    followRedirects: false,
    validateStatus: (value) => value == status,
    receiveDataWhenStatusError: false,
    headers: {
      'Accept': 'application/octet-stream, */*',
      if (range != null) 'Range': range,
    },
  );

  /// 校验响应 `Content-Type` 主类型必须严格为 `application/octet-stream`，避免把错误 HTML/JSON 当附件保存。
  bool _isAttachment(Headers headers) =>
      headers
          .value(Headers.contentTypeHeader)
          ?.split(';')
          .first
          .trim()
          .toLowerCase() ==
      'application/octet-stream';

  /// 删除指定 ID 的媒体资源。
  Future<void> deleteMedia(int mediaId) async {
    await _client.request<void>(
      '${ApiPaths.media}/$mediaId',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 将标准 `type/subtype` 字符串转换为 `DioMediaType`，格式异常时降级为二进制流类型。
  DioMediaType _parseContentType(String mime) {
    final parts = mime.split('/');
    if (parts.length == 2) {
      return DioMediaType(parts[0], parts[1]);
    }
    return DioMediaType('application', 'octet-stream');
  }
}
