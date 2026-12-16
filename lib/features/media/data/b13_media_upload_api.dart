// B13 媒体分片上传客户端（数据层）。
// 负责向后端初始化上传计划，并按计划分流至本地直传（委托 `MediaApi`）或 S3 预签名分片直传，
// 随后校验并提交分片回执完成合片，全程通过 `B13UploadProgress` 回调通知上游 UI。
// 关键不变量：S3 直传必须使用不带业务凭据的独立 `Dio` 实例且禁止重定向，所有错误与日志必须脱敏预签名参数。

import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:mime/mime.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';
import '../../posts/domain/post_models.dart';
import '../domain/b13_media_multipart.dart';
import 'media_api.dart';

/// S3 单个分片上传失败异常。
///
/// 构造时自动调用 `redactUploadError` 脱敏预签名 URL 与 ETag，
/// 并根据 `statusCode` 判断是否允许按重试策略重传。
class B13PartUploadException implements Exception {
  B13PartUploadException(String message, {this.statusCode})
    : message = redactUploadError(message);

  /// 脱敏后的错误描述信息。
  final String message;

  /// HTTP 状态码；网络层异常无响应时为 `null`。
  final int? statusCode;

  /// 网络中断（无状态码）或 5xx 服务端瞬态错误视为可重试。
  bool get isRetryable =>
      statusCode == null ||
      statusCode == 500 ||
      statusCode == 502 ||
      statusCode == 503 ||
      statusCode == 504;

  @override
  String toString() => message;
}

/// B13 协议媒体上传 API 封装。
///
/// 协调上传全流程：SHA-256 摘要计算 -> `initUpload` 协商上传模式 ->
/// 本地表单上传（`MediaApi`）或 S3 分片 PUT -> `completeUpload` 提交 ETag 回执。
/// 依赖 `_unsignedDio` 执行匿名 S3 直传，避免携带业务认证头或 Cookie 触发对象存储校验失败。
class B13MediaUploadApi {
  B13MediaUploadApi(
    this._client,
    this._mediaApi, {
    Dio? unsignedDio,
    DateTime Function()? now,
  }) : _unsignedDio =
           unsignedDio ??
           Dio(
             BaseOptions(
               // 禁止自动跟随重定向，防止预签名直传被重定向泄露或写入非预期目标。
               followRedirects: false,
               validateStatus: (_) => true,
               connectTimeout: const Duration(seconds: 20),
               sendTimeout: const Duration(minutes: 2),
               receiveTimeout: const Duration(seconds: 30),
             ),
           ),
       _now = now ?? _defaultNow;

  static DateTime _defaultNow() => DateTime.now().toUtc();

  final ApiClient _client;
  final MediaApi _mediaApi;
  final Dio _unsignedDio;
  final DateTime Function() _now;

  /// 向后端申请上传计划（`POST /media/uploads/init`）。
  ///
  /// 响应信封由 `B13UploadPlan.parseEnvelope` 严格校验，返回本地直传计划或 S3 分片计划。
  Future<B13UploadPlan> initUpload(
    B13UploadInitRequest request, {
    CancelToken? cancelToken,
  }) async {
    B13UploadPlan? parsed;
    await _client.request<void>(
      ApiPaths.mediaUploadsInit,
      method: 'POST',
      data: request.toJson(),
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = B13UploadPlan.parseEnvelope(
          envelope,
          scope: request.accessScope,
          fileSize: request.fileSize,
        );
      },
      decode: (_) {},
    );
    final plan = parsed;
    if (plan == null) {
      throw const FormatException('Missing upload init plan');
    }
    return plan;
  }

  /// 向单个 S3 预签名分片 URL 执行 PUT 上传，并返回带双引号的合法 `ETag`。
  ///
  /// 仅针对网络错误和 5xx 状态码重试（最多 `maxRetries` 次）；取消异常直接向上透传。
  Future<String> putS3Part({
    required String url,
    required Uint8List chunk,
    CancelToken? cancelToken,
    void Function(int sent, int total)? onSendProgress,
    int maxRetries = 2,
  }) async {
    final uri = Uri.parse(url);
    // 预先生成脱敏 URL，避免签名 query 参数混入异常文本。
    final cleanUrl = redactSignedUploadUrl(url);
    Object? lastError;

    for (var attempt = 0; attempt <= maxRetries; attempt++) {
      if (cancelToken?.isCancelled ?? false) {
        throw cancelToken!.cancelError!;
      }
      try {
        final response = await _unsignedDio.putUri<dynamic>(
          uri,
          data: Stream<Uint8List>.fromIterable([chunk]),
          options: Options(
            followRedirects: false,
            responseType: ResponseType.plain,
            validateStatus: (_) => true,
            headers: <String, Object?>{
              Headers.contentLengthHeader: chunk.length,
            },
            // Web 端显式关闭跨站凭据，避免触发对象存储 CORS 拦截。
            extra: const <String, Object?>{'withCredentials': false},
          ),
          onSendProgress: onSendProgress,
          cancelToken: cancelToken,
        );
        final status = response.statusCode ?? 0;
        if (status == 200) {
          final etag = response.headers.value('etag')?.trim() ?? '';
          // S3 合片契约要求每个分片回执必须提供合规的双引号 ETag。
          if (!isValidB13QuotedEtag(etag)) {
            throw B13PartUploadException(
              'S3 part upload missing valid quoted ETag ($cleanUrl)',
            );
          }
          return etag;
        }
        final failure = B13PartUploadException(
          'S3 part upload failed with HTTP $status ($cleanUrl)',
          statusCode: status,
        );
        if (!failure.isRetryable || attempt >= maxRetries) {
          throw failure;
        }
        lastError = failure;
      } on DioException catch (error) {
        // 主动取消不触发重试，保持取消语义即时生效。
        if (error.type == DioExceptionType.cancel) rethrow;
        final failure = B13PartUploadException(
          'S3 part upload network failure ($cleanUrl)',
        );
        if (attempt >= maxRetries) {
          throw failure;
        }
        lastError = failure;
      }
    }

    throw lastError ?? B13PartUploadException('S3 part upload failed ($cleanUrl)');
  }

  /// 提交所有分片 ETag 回执以完成 S3 分片合片，并校验返回资产是否符合目标访问域约束。
  Future<V2MediaAsset> completeUpload({
    required String uploadId,
    required B13UploadReceipt receipt,
    required B13AccessScope accessScope,
    CancelToken? cancelToken,
  }) async {
    if (!isValidB13UuidV4(uploadId)) {
      throw const FormatException('Invalid multipart uploadId');
    }
    V2MediaAsset? parsed;
    await _client.request<void>(
      ApiPaths.mediaUploadComplete(uploadId),
      method: 'POST',
      data: receipt.toJson(),
      cancelToken: cancelToken,
      validateSuccessEnvelope: (envelope) {
        parsed = _parseCompleteEnvelope(envelope, accessScope);
      },
      decode: (_) {},
    );
    final asset = parsed;
    if (asset == null) {
      throw const FormatException('Missing uploaded media receipt');
    }
    return asset;
  }

  /// 上传内存字节数组（适用于 Web 端或已载入内存的小媒体）。
  ///
  /// 通过文件名前缀与前 16 字节魔数推断 MIME，S3 模式下使用零拷贝 `Uint8List.sublistView` 按分片切片上传。
  Future<V2MediaAsset> uploadBytes({
    required Uint8List bytes,
    required String fileName,
    String mediaType = 'image',
    String? mimeType,
    String? altText,
    String? description,
    B13AccessScope accessScope = B13AccessScope.public,
    CancelToken? cancelToken,
    void Function(B13UploadProgress progress)? onProgress,
  }) async {
    final mime = normalizeB13MimeType(
      mimeType ?? lookupMimeType(fileName, headerBytes: bytes.take(16).toList()),
    );
    return _orchestrateUpload(
      fileName: fileName,
      mimeType: mime,
      fileSize: bytes.length,
      accessScope: accessScope,
      altText: altText,
      description: description,
      cancelToken: cancelToken,
      onProgress: onProgress,
      computeSha256: () async => computeSha256Hex(bytes),
      uploadLocal: () => _mediaApi.uploadBytes(
        bytes: bytes,
        fileName: fileName,
        mediaType: mediaType,
        mimeType: mime,
        altText: altText,
        description: description,
        accessScope: accessScope.wireValue,
        cancelToken: cancelToken,
      ),
      uploadS3Parts: (plan) async {
        final receipts = <B13CompletedPart>[];
        var sent = 0;
        for (var i = 0; i < plan.parts.length; i++) {
          _checkDeadline(plan, cancelToken);
          final part = plan.parts[i];
          final start = i * plan.partSize;
          final end = math.min(bytes.length, start + plan.partSize);
          final chunk = Uint8List.sublistView(bytes, start, end);
          final etag = await putS3Part(
            url: part.url,
            chunk: chunk,
            cancelToken: cancelToken,
          );
          receipts.add(B13CompletedPart(partNumber: part.partNumber, etag: etag));
          sent += chunk.length;
          onProgress?.call(
            B13UploadProgress(
              stage: B13UploadStage.uploadingParts,
              fileName: fileName,
              mode: 's3',
              completedParts: i + 1,
              totalParts: plan.parts.length,
              bytesSent: sent,
              totalBytes: bytes.length,
            ),
          );
        }
        return receipts;
      },
    );
  }

  /// 上传本地磁盘文件（适用于原生移动端/桌面端大文件）。
  ///
  /// 采用流式计算 SHA-256 与 `RandomAccessFile` 顺序按片读取，避免整文件一次性加载到内存导致 OOM。
  Future<V2MediaAsset> uploadFile({
    required File file,
    String mediaType = 'image',
    String? mimeType,
    String? altText,
    String? description,
    B13AccessScope accessScope = B13AccessScope.public,
    CancelToken? cancelToken,
    void Function(B13UploadProgress progress)? onProgress,
  }) async {
    final fileSize = await file.length();
    final fileName = file.uri.pathSegments.last;
    final header = await _readHeader(file);
    final mime = normalizeB13MimeType(
      mimeType ?? lookupMimeType(file.path, headerBytes: header),
    );
    return _orchestrateUpload(
      fileName: fileName,
      mimeType: mime,
      fileSize: fileSize,
      accessScope: accessScope,
      altText: altText,
      description: description,
      cancelToken: cancelToken,
      onProgress: onProgress,
      computeSha256: () => computeStreamSha256Hex(file.openRead()),
      uploadLocal: () => _mediaApi.uploadFile(
        file: file,
        mediaType: mediaType,
        altText: altText,
        description: description,
        accessScope: accessScope.wireValue,
        cancelToken: cancelToken,
      ),
      uploadS3Parts: (plan) async {
        final receipts = <B13CompletedPart>[];
        var sent = 0;
        final raf = await file.open(mode: FileMode.read);
        try {
          for (var i = 0; i < plan.parts.length; i++) {
            _checkDeadline(plan, cancelToken);
            final part = plan.parts[i];
            final remaining = fileSize - sent;
            final length = math.min(plan.partSize, remaining);
            final chunk = await raf.read(length);
            // 若上传期间文件被截断导致读取字节不足，立即中止避免提交损坏分片。
            if (chunk.length != length) {
              throw const FormatException('Unexpected EOF reading upload part');
            }
            final etag = await putS3Part(
              url: part.url,
              chunk: chunk,
              cancelToken: cancelToken,
            );
            receipts.add(
              B13CompletedPart(partNumber: part.partNumber, etag: etag),
            );
            sent += chunk.length;
            onProgress?.call(
              B13UploadProgress(
                stage: B13UploadStage.uploadingParts,
                fileName: fileName,
                mode: 's3',
                completedParts: i + 1,
                totalParts: plan.parts.length,
                bytesSent: sent,
                totalBytes: fileSize,
              ),
            );
          }
        } finally {
          await raf.close();
        }
        return receipts;
      },
    );
  }

  /// 统一编排上传状态机：哈希计算 -> 初始化协商 -> 本地/S3 分流 -> 合片完成 -> 终态/异常上报。
  ///
  /// 无论成功、取消还是失败，都会先推送脱敏后的 `B13UploadProgress`，再向调用方原样抛出异常。
  Future<V2MediaAsset> _orchestrateUpload({
    required String fileName,
    required String mimeType,
    required int fileSize,
    required B13AccessScope accessScope,
    String? altText,
    String? description,
    CancelToken? cancelToken,
    void Function(B13UploadProgress progress)? onProgress,
    required Future<String> Function() computeSha256,
    required Future<V2MediaAsset> Function() uploadLocal,
    required Future<List<B13CompletedPart>> Function(B13S3UploadPlan plan)
    uploadS3Parts,
  }) async {
    final totalParts = expectedB13PartCount(fileSize);
    String? activeMode;
    try {
      onProgress?.call(
        B13UploadProgress(
          stage: B13UploadStage.hashing,
          fileName: fileName,
          completedParts: 0,
          totalParts: totalParts,
          bytesSent: 0,
          totalBytes: fileSize,
        ),
      );
      final digest = await computeSha256();
      if (cancelToken?.isCancelled ?? false) throw cancelToken!.cancelError!;

      onProgress?.call(
        B13UploadProgress(
          stage: B13UploadStage.initializing,
          fileName: fileName,
          completedParts: 0,
          totalParts: totalParts,
          bytesSent: 0,
          totalBytes: fileSize,
        ),
      );

      final request = B13UploadInitRequest(
        fileName: fileName,
        mimeType: mimeType,
        fileSize: fileSize,
        sha256: digest,
        accessScope: accessScope,
        altText: altText?.trim(),
        description: description?.trim(),
      );
      final plan = await initUpload(request, cancelToken: cancelToken);
      if (plan is B13LocalUploadPlan) {
        activeMode = 'local';
        // 校验服务端下发的本地上传路径与当前访问域一致，防止私密媒体误落入公开路由。
        if (plan.uploadPath != accessScope.expectedLocalUploadPath) {
          throw const FormatException('Local upload path mismatch for scope');
        }
        onProgress?.call(
          B13UploadProgress(
            stage: B13UploadStage.uploadingLocal,
            fileName: fileName,
            mode: 'local',
            completedParts: 0,
            totalParts: 1,
            bytesSent: 0,
            totalBytes: fileSize,
          ),
        );
        final asset = await uploadLocal();
        onProgress?.call(
          B13UploadProgress(
            stage: B13UploadStage.completed,
            fileName: fileName,
            mode: 'local',
            completedParts: 1,
            totalParts: 1,
            bytesSent: fileSize,
            totalBytes: fileSize,
          ),
        );
        return asset;
      }

      final s3Plan = plan as B13S3UploadPlan;
      activeMode = 's3';
      final parts = await uploadS3Parts(s3Plan);
      // 合片请求前再次校验会话是否过期，避免向已失效的 uploadId 发起无效合片。
      _checkDeadline(s3Plan, cancelToken);

      onProgress?.call(
        B13UploadProgress(
          stage: B13UploadStage.completing,
          fileName: fileName,
          mode: 's3',
          completedParts: s3Plan.parts.length,
          totalParts: s3Plan.parts.length,
          bytesSent: fileSize,
          totalBytes: fileSize,
        ),
      );

      final asset = await completeUpload(
        uploadId: s3Plan.uploadId,
        receipt: B13UploadReceipt(parts),
        accessScope: accessScope,
        cancelToken: cancelToken,
      );
      onProgress?.call(
        B13UploadProgress(
          stage: B13UploadStage.completed,
          fileName: fileName,
          mode: 's3',
          completedParts: s3Plan.parts.length,
          totalParts: s3Plan.parts.length,
          bytesSent: fileSize,
          totalBytes: fileSize,
        ),
      );
      return asset;
    } on DioException catch (error) {
      if (error.type == DioExceptionType.cancel) {
        onProgress?.call(
          B13UploadProgress(
            stage: B13UploadStage.cancelled,
            fileName: fileName,
            mode: activeMode,
            completedParts: 0,
            totalParts: totalParts,
            bytesSent: 0,
            totalBytes: fileSize,
          ),
        );
      } else {
        onProgress?.call(
          B13UploadProgress(
            stage: B13UploadStage.failed,
            fileName: fileName,
            mode: activeMode,
            completedParts: 0,
            totalParts: totalParts,
            bytesSent: 0,
            totalBytes: fileSize,
            errorMessage: redactUploadError(error),
            retryable: isRetryableB13Error(error),
          ),
        );
      }
      rethrow;
    } catch (error) {
      final isRetryable =
          (error is B13PartUploadException && error.isRetryable) ||
          isRetryableB13Error(error);
      onProgress?.call(
        B13UploadProgress(
          stage: B13UploadStage.failed,
          fileName: fileName,
          mode: activeMode,
          completedParts: 0,
          totalParts: totalParts,
          bytesSent: 0,
          totalBytes: fileSize,
          errorMessage: redactUploadError(error),
          retryable: isRetryable,
        ),
      );
      rethrow;
    }
  }

  /// 校验当前上传是否已取消或已超过预签名计划截止时间（过期统一抛出 40401 异常）。
  void _checkDeadline(B13S3UploadPlan plan, CancelToken? cancelToken) {
    if (cancelToken?.isCancelled ?? false) {
      throw cancelToken!.cancelError!;
    }
    if (!_now().isBefore(plan.expiresAt)) {
      throw ApiException(
        code: 40401,
        statusCode: 404,
        message: 'Upload session expired',
      );
    }
  }

  /// 严格校验合片响应信封与资产字段，按公私访问域分别执行隐私边界防泄漏检查。
  ///
  /// - 私有域（chat/post）：禁止返回 `blurhash`、`variants` 或非空 `thumbnail_url`，且路由必须走受保护内容接口；
  /// - 公开域（public）：校验可选 `blurhash` 与多规格 `variants` 一致性，且不能误指向私有内容路由。
  V2MediaAsset _parseCompleteEnvelope(
    Object? envelope,
    B13AccessScope scope,
  ) {
    if (envelope is! Map ||
        envelope.length != 4 ||
        envelope['code'] != 200 ||
        envelope['message'] != 'media uploaded' ||
        !envelope.containsKey('meta') ||
        envelope['meta'] != null ||
        envelope['data'] is! Map) {
      throw const FormatException('Invalid upload complete envelope');
    }
    final data = toMap(envelope['data']);
    final id = data['media_id'];
    final url = data['public_url'];
    // media_id 必须落在 JS 安全整数范围 [1, 2^53 - 1] 内且资产已就绪。
    if (id is! int ||
        id <= 0 ||
        id > 9007199254740991 ||
        data['status'] != 'ready' ||
        url is! String ||
        url.trim().isEmpty) {
      throw const FormatException('Invalid completed media receipt');
    }

    final isPrivate = scope != B13AccessScope.public;
    if (isPrivate) {
      // 私有附件严禁暴露公开缩略图/预览变体或 BlurHash，防止敏感内容元数据泄漏。
      if (data.containsKey('blurhash') ||
          data.containsKey('variants') ||
          !data.containsKey('thumbnail_url') ||
          data['thumbnail_url'] != null) {
        throw const FormatException('Private media receipt leaked preview fields');
      }
    } else {
      final rawHash = data['blurhash'];
      if (rawHash != null &&
          (rawHash is! String || !isValidMediaBlurHash(rawHash))) {
        throw const FormatException('Invalid blurhash in public media receipt');
      }
      if (data.containsKey('variants') &&
          data['variants'] != null &&
          MediaVariants.tryParse(
                data['variants'],
                thumbnailUrl: toStrOrNull(data['thumbnail_url']),
                publicUrl: url,
                isPrivate: false,
                requireMatchingThumbnail: true,
              ) ==
              null) {
        throw const FormatException('Invalid variants in public media receipt');
      }
    }

    final asset = V2MediaAsset.fromJson(data);
    // 最终路由一致性断言：私有资产必须有受保护内容路径，公开资产不得落入私有内容路由。
    if (isPrivate ? asset.privateContentPath == null : asset.usesContentRoute) {
      throw const FormatException('Media receipt scope route mismatch');
    }
    return asset;
  }

  /// 读取文件头部最多 16 字节用于魔数 MIME 类型探测。
  Future<List<int>> _readHeader(File file) async {
    final raf = await file.open(mode: FileMode.read);
    try {
      return await raf.read(16);
    } finally {
      await raf.close();
    }
  }
}
