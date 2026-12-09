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

class B13PartUploadException implements Exception {
  B13PartUploadException(String message, {this.statusCode})
    : message = redactUploadError(message);

  final String message;
  final int? statusCode;

  bool get isRetryable =>
      statusCode == null ||
      statusCode == 500 ||
      statusCode == 502 ||
      statusCode == 503 ||
      statusCode == 504;

  @override
  String toString() => message;
}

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

  Future<String> putS3Part({
    required String url,
    required Uint8List chunk,
    CancelToken? cancelToken,
    void Function(int sent, int total)? onSendProgress,
    int maxRetries = 2,
  }) async {
    final uri = Uri.parse(url);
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
            extra: const <String, Object?>{'withCredentials': false},
          ),
          onSendProgress: onSendProgress,
          cancelToken: cancelToken,
        );
        final status = response.statusCode ?? 0;
        if (status == 200) {
          final etag = response.headers.value('etag')?.trim() ?? '';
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
    if (isPrivate ? asset.privateContentPath == null : asset.usesContentRoute) {
      throw const FormatException('Media receipt scope route mismatch');
    }
    return asset;
  }

  Future<List<int>> _readHeader(File file) async {
    final raf = await file.open(mode: FileMode.read);
    try {
      return await raf.read(16);
    } finally {
      await raf.close();
    }
  }
}
