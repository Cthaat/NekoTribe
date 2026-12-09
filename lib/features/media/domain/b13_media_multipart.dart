import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_exception.dart';
import '../../posts/domain/post_models.dart';

const bool kB13MediaMultipartEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B13_CLIENT_ENABLED',
  defaultValue: false,
);

const int kB13PartSize = 8388608;
const int kB13MaxFileSize = 524288000;
const int kB13MaxParts = 63;
const int kB13MaxFileNameBytes = 255;
const int kB13MaxAltTextBytes = 500;
const int kB13MaxDescriptionBytes = 1000;

const String kB13BlurHashAlphabet =
    r'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

final RegExp _blurHashRegex = RegExp(
  r'^L[0-9A-Za-z#$%*+,.:;=?@\[\]^_{|}~\-]{27}$',
);
final RegExp _fileNameRegex = RegExp(
  r'^(?!\.{1,2}$)[^/\\\x00-\x1F\x7F]+$',
);
final RegExp _mimeTypeRegex = RegExp(
  r'^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$',
);
final RegExp _sha256Regex = RegExp(r'^[0-9a-f]{64}$');
final RegExp _uuidV4Regex = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
);
final RegExp _quotedEtagRegex = RegExp(r'^"[^"\r\n]+"$');

enum B13AccessScope {
  public('public'),
  chat('chat'),
  post('post');

  const B13AccessScope(this.wireValue);
  final String wireValue;

  String get expectedLocalUploadPath =>
      this == public ? ApiPaths.media : ApiPaths.privateMediaUpload;

  static B13AccessScope fromWire(String? raw) {
    return switch (raw) {
      'public' || null => B13AccessScope.public,
      'chat' => B13AccessScope.chat,
      'post' => B13AccessScope.post,
      _ => throw ArgumentError.value(raw, 'accessScope'),
    };
  }
}

enum B13MediaVariantSlot { thumb, medium, original }

enum B13UploadStage {
  hashing,
  initializing,
  uploadingLocal,
  uploadingParts,
  completing,
  completed,
  failed,
  cancelled,
}

class MediaVariants {
  const MediaVariants({
    required this.thumb,
    required this.medium,
    required this.original,
  });

  final String thumb;
  final String medium;
  final String original;

  static MediaVariants? tryParse(
    Object? raw, {
    String? thumbnailUrl,
    String? publicUrl,
    bool isPrivate = false,
    bool requireMatchingThumbnail = false,
  }) {
    if (isPrivate || raw is! Map) return null;
    if (raw.length != 3 ||
        !raw.containsKey('thumb') ||
        !raw.containsKey('medium') ||
        !raw.containsKey('original')) {
      return null;
    }
    final thumb = raw['thumb'];
    final medium = raw['medium'];
    final original = raw['original'];
    if (thumb is! String ||
        thumb.isEmpty ||
        medium is! String ||
        medium.isEmpty ||
        original is! String ||
        original.isEmpty) {
      return null;
    }
    if (requireMatchingThumbnail) {
      if (thumbnailUrl == null || thumbnailUrl.isEmpty || thumb != thumbnailUrl) {
        return null;
      }
    } else if (thumbnailUrl != null &&
        thumbnailUrl.isNotEmpty &&
        thumb != thumbnailUrl) {
      return null;
    }
    if (publicUrl != null && publicUrl.isNotEmpty && original != publicUrl) {
      return null;
    }
    return MediaVariants(thumb: thumb, medium: medium, original: original);
  }
}

bool isValidMediaBlurHash(String? value) {
  return value != null && value.length == 28 && _blurHashRegex.hasMatch(value);
}

int _decodeBase83(String value, int start, int end) {
  var result = 0;
  for (var i = start; i < end; i++) {
    final idx = kB13BlurHashAlphabet.indexOf(value[i]);
    if (idx < 0) return -1;
    result = result * 83 + idx;
  }
  return result;
}

double _srgbToLinear(int value) {
  final v = value / 255.0;
  return v <= 0.04045
      ? v / 12.92
      : math.pow((v + 0.055) / 1.055, 2.4).toDouble();
}

int _linearToSrgbByte(double value) {
  final clamped = value.clamp(0.0, 1.0);
  final scaled = clamped <= 0.0031308
      ? clamped * 12.92
      : 1.055 * math.pow(clamped, 1.0 / 2.4).toDouble() - 0.055;
  return (scaled * 255.0).round().clamp(0, 255);
}

double _signPow(double val, double exp) {
  return (val < 0 ? -1.0 : (val > 0 ? 1.0 : 0.0)) *
      math.pow(val.abs(), exp).toDouble();
}

Uint8List? decodeBlurHashRgba(
  String hash, {
  int width = 32,
  int height = 24,
}) {
  if (!isValidMediaBlurHash(hash) || width < 1 || height < 1) {
    return null;
  }
  final sizeFlag = _decodeBase83(hash, 0, 1);
  if (sizeFlag < 0) return null;
  final numY = (sizeFlag ~/ 9) + 1;
  final numX = (sizeFlag % 9) + 1;
  if (hash.length != 4 + 2 * numX * numY) {
    return null;
  }

  final quantisedMax = _decodeBase83(hash, 1, 2);
  if (quantisedMax < 0) return null;
  final maxValue = (quantisedMax + 1) / 166.0;

  final dcVal = _decodeBase83(hash, 2, 6);
  if (dcVal < 0) return null;

  final rCoeffs = List<double>.filled(numX * numY, 0.0);
  final gCoeffs = List<double>.filled(numX * numY, 0.0);
  final bCoeffs = List<double>.filled(numX * numY, 0.0);
  rCoeffs[0] = _srgbToLinear(dcVal >> 16);
  gCoeffs[0] = _srgbToLinear((dcVal >> 8) & 255);
  bCoeffs[0] = _srgbToLinear(dcVal & 255);

  for (var i = 1; i < numX * numY; i++) {
    final val = _decodeBase83(hash, 4 + i * 2, 6 + i * 2);
    if (val < 0) return null;
    final quantR = val ~/ (19 * 19);
    final quantG = (val ~/ 19) % 19;
    final quantB = val % 19;
    rCoeffs[i] = _signPow((quantR - 9) / 9.0, 2.0) * maxValue;
    gCoeffs[i] = _signPow((quantG - 9) / 9.0, 2.0) * maxValue;
    bCoeffs[i] = _signPow((quantB - 9) / 9.0, 2.0) * maxValue;
  }

  final pixels = Uint8List(width * height * 4);
  for (var y = 0; y < height; y++) {
    for (var x = 0; x < width; x++) {
      var r = 0.0;
      var g = 0.0;
      var b = 0.0;
      for (var j = 0; j < numY; j++) {
        final cosY = math.cos(math.pi * y * j / height);
        for (var i = 0; i < numX; i++) {
          final basis = math.cos(math.pi * x * i / width) * cosY;
          final idx = j * numX + i;
          r += rCoeffs[idx] * basis;
          g += gCoeffs[idx] * basis;
          b += bCoeffs[idx] * basis;
        }
      }
      final offset = 4 * (y * width + x);
      pixels[offset] = _linearToSrgbByte(r);
      pixels[offset + 1] = _linearToSrgbByte(g);
      pixels[offset + 2] = _linearToSrgbByte(b);
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

String normalizeB13MimeType(String? raw) {
  final base = (raw ?? '').split(';').first.trim().toLowerCase();
  return isValidB13MimeType(base) ? base : 'application/octet-stream';
}

bool isValidB13FileName(String value) {
  return value.isNotEmpty &&
      value.length <= kB13MaxFileNameBytes &&
      utf8.encode(value).length <= kB13MaxFileNameBytes &&
      _fileNameRegex.hasMatch(value);
}

bool isValidB13MimeType(String value) {
  return value.isNotEmpty &&
      value.length <= 100 &&
      _mimeTypeRegex.hasMatch(value);
}

bool isValidB13Sha256(String value) => _sha256Regex.hasMatch(value);

bool isValidB13UuidV4(String value) => _uuidV4Regex.hasMatch(value);

bool isValidB13QuotedEtag(String value) =>
    value.length >= 3 && value.length <= 256 && _quotedEtagRegex.hasMatch(value);

int expectedB13PartCount(int fileSize) {
  RangeError.checkValueInInterval(fileSize, 1, kB13MaxFileSize, 'fileSize');
  return (fileSize + kB13PartSize - 1) ~/ kB13PartSize;
}

class B13UploadInitRequest {
  const B13UploadInitRequest({
    required this.fileName,
    required this.mimeType,
    required this.fileSize,
    required this.sha256,
    required this.accessScope,
    this.altText,
    this.description,
  });

  final String fileName;
  final String mimeType;
  final int fileSize;
  final String sha256;
  final B13AccessScope accessScope;
  final String? altText;
  final String? description;

  void validate() {
    if (!isValidB13FileName(fileName)) {
      throw const FormatException('Invalid file_name');
    }
    if (!isValidB13MimeType(mimeType)) {
      throw const FormatException('Invalid mime_type');
    }
    expectedB13PartCount(fileSize);
    if (!isValidB13Sha256(sha256)) {
      throw const FormatException('Invalid sha256');
    }
    final alt = altText;
    if (alt != null && alt.isNotEmpty && utf8.encode(alt).length > kB13MaxAltTextBytes) {
      throw const FormatException('alt_text exceeds 500 UTF-8 bytes');
    }
    final desc = description;
    if (desc != null &&
        desc.isNotEmpty &&
        utf8.encode(desc).length > kB13MaxDescriptionBytes) {
      throw const FormatException('description exceeds 1000 UTF-8 bytes');
    }
  }

  Map<String, Object?> toJson() {
    validate();
    final alt = altText;
    final desc = description;
    return <String, Object?>{
      'file_name': fileName,
      'mime_type': mimeType,
      'file_size': fileSize,
      'sha256': sha256,
      'access_scope': accessScope.wireValue,
      if (alt != null && alt.isNotEmpty) 'alt_text': alt,
      if (desc != null && desc.isNotEmpty) 'description': desc,
    };
  }
}

sealed class B13UploadPlan {
  const B13UploadPlan();

  static B13UploadPlan parseEnvelope(
    Object? envelope, {
    required B13AccessScope scope,
    required int fileSize,
  }) {
    if (envelope is! Map ||
        envelope.length != 4 ||
        envelope['code'] != 200 ||
        envelope['message'] != 'upload initialized' ||
        !envelope.containsKey('meta') ||
        envelope['meta'] != null ||
        envelope['data'] is! Map) {
      throw const FormatException('Invalid upload init envelope');
    }
    final data = Map<String, dynamic>.from(envelope['data'] as Map);
    final mode = data['mode'];
    if (mode == 'local') {
      final path = data['upload_path'];
      if (data.length != 2 ||
          !data.containsKey('upload_path') ||
          path != scope.expectedLocalUploadPath) {
        throw const FormatException(
          'Local upload path does not match access scope',
        );
      }
      return B13LocalUploadPlan(uploadPath: path as String);
    }

    if (mode == 's3') {
      if (data.length != 5 ||
          !data.containsKey('upload_id') ||
          !data.containsKey('expires_at') ||
          !data.containsKey('part_size') ||
          !data.containsKey('parts')) {
        throw const FormatException('Unexpected fields in S3 upload plan');
      }
      final uploadId = data['upload_id'];
      if (uploadId is! String || !isValidB13UuidV4(uploadId)) {
        throw const FormatException('Invalid upload_id');
      }
      final expiresRaw = data['expires_at'];
      final expiresAt = expiresRaw is String ? DateTime.tryParse(expiresRaw) : null;
      if (expiresAt == null) {
        throw const FormatException('Invalid expires_at');
      }
      if (data['part_size'] != kB13PartSize) {
        throw const FormatException('Invalid part_size');
      }
      final expectedCount = expectedB13PartCount(fileSize);
      final rawParts = data['parts'];
      if (rawParts is! List ||
          rawParts.length != expectedCount ||
          rawParts.length > kB13MaxParts) {
        throw const FormatException('Invalid S3 part count');
      }
      final parts = <B13S3PartDescriptor>[];
      for (var i = 0; i < rawParts.length; i++) {
        final rawPart = rawParts[i];
        if (rawPart is! Map ||
            rawPart.length != 2 ||
            rawPart['part_number'] != i + 1 ||
            rawPart['url'] is! String) {
          throw const FormatException('Invalid S3 part descriptor');
        }
        final urlStr = rawPart['url'] as String;
        final uri = Uri.tryParse(urlStr);
        if (uri == null ||
            (uri.scheme != 'http' && uri.scheme != 'https') ||
            uri.host.isEmpty) {
          throw const FormatException('Invalid signed part URL');
        }
        parts.add(B13S3PartDescriptor(partNumber: i + 1, url: urlStr));
      }
      return B13S3UploadPlan(
        uploadId: uploadId,
        expiresAt: expiresAt.toUtc(),
        partSize: kB13PartSize,
        parts: List.unmodifiable(parts),
      );
    }

    throw const FormatException('Unsupported upload init mode');
  }
}

class B13LocalUploadPlan extends B13UploadPlan {
  const B13LocalUploadPlan({required this.uploadPath});
  final String uploadPath;
}

class B13S3PartDescriptor {
  const B13S3PartDescriptor({required this.partNumber, required this.url});
  final int partNumber;
  final String url;
}

class B13S3UploadPlan extends B13UploadPlan {
  const B13S3UploadPlan({
    required this.uploadId,
    required this.expiresAt,
    required this.partSize,
    required this.parts,
  });

  final String uploadId;
  final DateTime expiresAt;
  final int partSize;
  final List<B13S3PartDescriptor> parts;
}

class B13CompletedPart {
  const B13CompletedPart({required this.partNumber, required this.etag});
  final int partNumber;
  final String etag;
}

class B13UploadReceipt {
  const B13UploadReceipt(this.parts);
  final List<B13CompletedPart> parts;

  Map<String, Object?> toJson() {
    if (parts.isEmpty || parts.length > kB13MaxParts) {
      throw const FormatException('Invalid receipt part count');
    }
    final serialized = <Map<String, Object?>>[];
    for (var i = 0; i < parts.length; i++) {
      final part = parts[i];
      if (part.partNumber != i + 1 || !isValidB13QuotedEtag(part.etag)) {
        throw const FormatException('Invalid part receipt ordering or ETag');
      }
      serialized.add(<String, Object?>{
        'part_number': part.partNumber,
        'etag': part.etag,
      });
    }
    return <String, Object?>{'parts': serialized};
  }
}

class B13UploadProgress {
  const B13UploadProgress({
    required this.stage,
    required this.fileName,
    this.mode,
    required this.completedParts,
    required this.totalParts,
    required this.bytesSent,
    required this.totalBytes,
    this.errorMessage,
    this.retryable = false,
  });

  final B13UploadStage stage;
  final String fileName;
  final String? mode;
  final int completedParts;
  final int totalParts;
  final int bytesSent;
  final int totalBytes;
  final String? errorMessage;
  final bool retryable;

  double get fraction {
    return switch (stage) {
      B13UploadStage.hashing => 0.04,
      B13UploadStage.initializing => 0.08,
      B13UploadStage.uploadingLocal => 0.55,
      B13UploadStage.uploadingParts => totalBytes > 0
          ? (0.10 + 0.82 * (bytesSent / totalBytes)).clamp(0.10, 0.92)
          : 0.50,
      B13UploadStage.completing => 0.95,
      B13UploadStage.completed => 1.0,
      B13UploadStage.failed || B13UploadStage.cancelled => totalBytes > 0
          ? (bytesSent / totalBytes).clamp(0.0, 1.0)
          : 0.0,
    };
  }
}

class _SingleDigestSink implements Sink<Digest> {
  Digest? value;

  @override
  void add(Digest data) {
    value = data;
  }

  @override
  void close() {}
}

String computeSha256Hex(Uint8List bytes) => sha256.convert(bytes).toString();

Future<String> computeStreamSha256Hex(Stream<List<int>> chunks) async {
  final sink = _SingleDigestSink();
  final input = sha256.startChunkedConversion(sink);
  await for (final chunk in chunks) {
    input.add(chunk);
  }
  input.close();
  final digest = sink.value;
  if (digest == null) {
    throw StateError('SHA-256 digest did not produce output');
  }
  return digest.toString();
}

String redactSignedUploadUrl(String rawUrl) {
  final uri = Uri.tryParse(rawUrl);
  if (uri == null || !uri.hasScheme || uri.host.isEmpty) {
    final q = rawUrl.indexOf('?');
    final f = rawUrl.indexOf('#');
    final cut = switch ((q >= 0, f >= 0)) {
      (true, true) => math.min(q, f),
      (true, false) => q,
      (false, true) => f,
      (false, false) => -1,
    };
    return cut >= 0 ? rawUrl.substring(0, cut) : rawUrl;
  }
  return Uri(
    scheme: uri.scheme,
    host: uri.host,
    port: uri.hasPort ? uri.port : null,
    path: uri.path,
  ).toString();
}

String redactUploadError(Object error) {
  return error
      .toString()
      .replaceAll(RegExp(r'(https?://[^\s?#]+)\?[^\s]*'), r'$1?[REDACTED]')
      .replaceAll(
        RegExp(r'X-Amz-[A-Za-z0-9-]+=[A-Za-z0-9%._~+/=-]+'),
        'X-Amz-[REDACTED]',
      )
      .replaceAll(RegExp(r'"[^"\r\n]{1,254}"'), '"[ETAG]"');
}

bool isRetryableB13Error(Object error) {
  if (error is ApiException) {
    if (error.code == 40901 || error.code == 50301) return true;
    final status = error.statusCode;
    return status == 409 ||
        status == 500 ||
        status == 502 ||
        status == 503 ||
        status == 504;
  }
  return false;
}

String selectB13MediaUrl(
  V2MediaAsset asset, {
  required B13MediaVariantSlot slot,
  required bool enabled,
}) {
  if (!enabled ||
      asset.privateContentPath != null ||
      asset.usesContentRoute ||
      asset.variants == null) {
    return asset.publicUrl;
  }
  final variants = asset.variants!;
  return switch (slot) {
    B13MediaVariantSlot.thumb => variants.thumb,
    B13MediaVariantSlot.medium => variants.medium,
    B13MediaVariantSlot.original => variants.original,
  };
}
