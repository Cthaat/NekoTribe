// B13 媒体分片上传与展示变体领域模型及纯函数工具集（领域层）。
// 定义了分片契约常量、访问域枚举、初始化请求与上传计划解析、BlurHash 4x3 纯 Dart RGBA 解码、
// SHA-256 流式摘要、预签名 URL/错误脱敏及媒体变体槽位选择规则。
// 被 `B13MediaUploadApi`、`B13BlurHashPlaceholder`、`B13UploadProgressBanner` 及帖子媒体模型共同消费。

import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_exception.dart';
import '../../posts/domain/post_models.dart';

/// 编译期特性开关默认值：是否默认启用 B13 客户端分片上传与变体路由。
const bool kB13MediaMultipartEnabledDefault = bool.fromEnvironment(
  'NEKOTRIBE_B13_CLIENT_ENABLED',
  defaultValue: true,
);

/// 单个 S3 分片固定大小（8 MiB）。
const int kB13PartSize = 8388608;

/// 单文件最大允许体积（500 MiB）。
const int kB13MaxFileSize = 524288000;

/// 单次分片上传允许的最大分片数量（`ceil(500 MiB / 8 MiB) = 63`）。
const int kB13MaxParts = 63;

/// 文件名最大 UTF-8 字节数。
const int kB13MaxFileNameBytes = 255;

/// 替代文本最大 UTF-8 字节数。
const int kB13MaxAltTextBytes = 500;

/// 媒体描述最大 UTF-8 字节数。
const int kB13MaxDescriptionBytes = 1000;

/// BlurHash Base83 编码字符表（字符下标即对应数值 0..82）。
const String kB13BlurHashAlphabet =
    r'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

// 仅接受服务端固定 4x3 分量（sizeFlag = 'L'，总长 4 + 2*4*3 = 28）的规范 BlurHash。
final RegExp _blurHashRegex = RegExp(
  r'^L[0-9A-Za-z#$%*+,.:;=?@\[\]^_{|}~\-]{27}$',
);
// 禁止 `.` / `..` 路径遍历、路径分隔符与控制字符。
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

/// 媒体访问作用域，决定本地上传回退路径以及服务端是否允许生成公开预览变体。
enum B13AccessScope {
  public('public'),
  chat('chat'),
  post('post');

  const B13AccessScope(this.wireValue);

  /// 与后端协议一致的序列化字符串。
  final String wireValue;

  /// 该作用域对应的本地直传接口路径（公开走 `/media`，私有统一走受保护上传路由）。
  String get expectedLocalUploadPath =>
      this == public ? ApiPaths.media : ApiPaths.privateMediaUpload;

  /// 将协议字符串解析为枚举值，`null` 默认视为公开作用域。
  static B13AccessScope fromWire(String? raw) {
    return switch (raw) {
      'public' || null => B13AccessScope.public,
      'chat' => B13AccessScope.chat,
      'post' => B13AccessScope.post,
      _ => throw ArgumentError.value(raw, 'accessScope'),
    };
  }
}

/// 公开图片的多分辨率展示槽位（缩略图 / 中图 / 原图）。
enum B13MediaVariantSlot { thumb, medium, original }

/// B13 上传状态机各阶段，驱动进度条分段映射与 UI 提示文案。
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

/// 公开媒体的多规格 URL 集合。
///
/// 严格要求三键完整且与外层 `thumbnail_url` / `public_url` 保持一致；私有媒体始终拒绝解析。
class MediaVariants {
  const MediaVariants({
    required this.thumb,
    required this.medium,
    required this.original,
  });

  final String thumb;
  final String medium;
  final String original;

  /// 安全解析变体字典；任一契约不满足（包括私有资产、字段缺失或 URL 不匹配）均返回 `null`。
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

/// 校验字符串是否为本系统约定的 28 字符 4x3 BlurHash。
bool isValidMediaBlurHash(String? value) {
  return value != null && value.length == 28 && _blurHashRegex.hasMatch(value);
}

// 按 Base83 解码指定子串区间的整数值；包含非法字符时返回 -1。
int _decodeBase83(String value, int start, int end) {
  var result = 0;
  for (var i = start; i < end; i++) {
    final idx = kB13BlurHashAlphabet.indexOf(value[i]);
    if (idx < 0) return -1;
    result = result * 83 + idx;
  }
  return result;
}

// sRGB [0..255] 转线性光强 [0.0..1.0]（IEC 61966-2-1 分段伽马逆变换）。
double _srgbToLinear(int value) {
  final v = value / 255.0;
  return v <= 0.04045
      ? v / 12.92
      : math.pow((v + 0.055) / 1.055, 2.4).toDouble();
}

// 线性光强 [0.0..1.0] 经伽马编码还原为 sRGB 字节 [0..255]。
int _linearToSrgbByte(double value) {
  final clamped = value.clamp(0.0, 1.0);
  final scaled = clamped <= 0.0031308
      ? clamped * 12.92
      : 1.055 * math.pow(clamped, 1.0 / 2.4).toDouble() - 0.055;
  return (scaled * 255.0).round().clamp(0, 255);
}

// 保留符号的幂函数，用于还原 BlurHash 量化后的交流（AC）DCT 系数。
double _signPow(double val, double exp) {
  return (val < 0 ? -1.0 : (val > 0 ? 1.0 : 0.0)) *
      math.pow(val.abs(), exp).toDouble();
}

/// 将合法 BlurHash 解码为指定尺寸的 `RGBA8888` 像素缓冲，供 `ui.decodeImageFromPixels` 绘制占位图。
///
/// 解码步骤：Base83 解析网格分量与最大 AC 幅度 -> 还原 DC/AC 线性 RGB 系数 ->
/// 二维余弦逆变换（IDCT）合成每个像素并转换回 sRGB。非法输入返回 `null`。
Uint8List? decodeBlurHashRgba(
  String hash, {
  int width = 32,
  int height = 24,
}) {
  if (!isValidMediaBlurHash(hash) || width < 1 || height < 1) {
    return null;
  }
  // 首字节编码水平/垂直 DCT 分量个数（numX, numY），验证总长度与分量数匹配。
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

  // 字节 2..6 存储平均色（DC 分量），按 24-bit RGB 解包后转为线性空间。
  final dcVal = _decodeBase83(hash, 2, 6);
  if (dcVal < 0) return null;

  final rCoeffs = List<double>.filled(numX * numY, 0.0);
  final gCoeffs = List<double>.filled(numX * numY, 0.0);
  final bCoeffs = List<double>.filled(numX * numY, 0.0);
  rCoeffs[0] = _srgbToLinear(dcVal >> 16);
  gCoeffs[0] = _srgbToLinear((dcVal >> 8) & 255);
  bCoeffs[0] = _srgbToLinear(dcVal & 255);

  // 后续每 2 字符解码一个 19x19x19 量化的 AC 频率分量。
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

  // 逐像素执行 2D 余弦基函数求和并输出不透明 RGBA8888 字节。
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

/// 剥离 MIME 参数（如 `; charset=utf-8`）并转小写；格式非法时兜底为 `application/octet-stream`。
String normalizeB13MimeType(String? raw) {
  final base = (raw ?? '').split(';').first.trim().toLowerCase();
  return isValidB13MimeType(base) ? base : 'application/octet-stream';
}

/// 校验上传文件名非空、UTF-8 字节不超限且无路径分隔符或控制字符。
bool isValidB13FileName(String value) {
  return value.isNotEmpty &&
      value.length <= kB13MaxFileNameBytes &&
      utf8.encode(value).length <= kB13MaxFileNameBytes &&
      _fileNameRegex.hasMatch(value);
}

/// 校验规范化后的 MIME 类型格式与长度上限（100 字符）。
bool isValidB13MimeType(String value) {
  return value.isNotEmpty &&
      value.length <= 100 &&
      _mimeTypeRegex.hasMatch(value);
}

/// 校验 64 位小写十六进制 SHA-256 摘要格式。
bool isValidB13Sha256(String value) => _sha256Regex.hasMatch(value);

/// 校验标准小写 UUID v4 格式（用于校验 S3 `upload_id`）。
bool isValidB13UuidV4(String value) => _uuidV4Regex.hasMatch(value);

/// 校验 S3 分片返回的带双引号 ETag 格式与合理长度范围。
bool isValidB13QuotedEtag(String value) =>
    value.length >= 3 && value.length <= 256 && _quotedEtagRegex.hasMatch(value);

/// 根据文件字节大小计算预期分片总数（向上取整），同时断言文件大小处于 `[1, kB13MaxFileSize]`。
int expectedB13PartCount(int fileSize) {
  RangeError.checkValueInInterval(fileSize, 1, kB13MaxFileSize, 'fileSize');
  return (fileSize + kB13PartSize - 1) ~/ kB13PartSize;
}

/// 上传初始化请求载荷，发送前在客户端侧完成全部字段契约校验。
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

  /// 按后端协议逐项校验请求参数，不合法时抛出 `FormatException` 或 `RangeError`。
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

  /// 校验通过后序列化为请求 JSON（空字符串的可选文本字段将被省略）。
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

/// 上传初始化协商结果封闭类（`B13LocalUploadPlan` 或 `B13S3UploadPlan`）。
sealed class B13UploadPlan {
  const B13UploadPlan();

  /// 严格校验 `/media/uploads/init` 响应信封，并按 `mode` 解析为本地计划或 S3 分片计划。
  ///
  /// S3 模式下会校验 `upload_id`、过期时间、固定分片大小、分片总数、1-based 连续编号及合法 HTTP(S) 签名 URL。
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
        // 强制要求分片按 part_number = 1..N 严格顺序排列，避免错片写入。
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

/// 本地直传计划，指示客户端回退到应用服务器 `uploadPath` 上传。
class B13LocalUploadPlan extends B13UploadPlan {
  const B13LocalUploadPlan({required this.uploadPath});
  final String uploadPath;
}

/// 单个 S3 分片描述：1-based 分片序号及其对应的预签名 PUT URL。
class B13S3PartDescriptor {
  const B13S3PartDescriptor({required this.partNumber, required this.url});
  final int partNumber;
  final String url;
}

/// S3 分片上传计划，包含上传会话 ID、UTC 过期时间、分片字节大小及有序分片列表。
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

/// 已上传成功的单个分片回执（序号与带双引号 ETag）。
class B13CompletedPart {
  const B13CompletedPart({required this.partNumber, required this.etag});
  final int partNumber;
  final String etag;
}

/// 提交给合片接口的分片回执集合，序列化时强制校验序号连续性与 ETag 格式。
class B13UploadReceipt {
  const B13UploadReceipt(this.parts);
  final List<B13CompletedPart> parts;

  /// 校验回执顺序与数量合法后序列化为合片请求体。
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

/// 上传进度快照，驱动 `B13UploadProgressBanner` 与状态底部面板渲染。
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

  /// 将离散上传阶段与字节进度平滑映射至 `[0.0, 1.0]` 进度条比例。
  ///
  /// 分片传输区间占据 `[0.10, 0.92]`，为前置哈希/初始化（0.04~0.08）和末尾合片（0.95）保留可见进度空间。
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

// 接收 `sha256.startChunkedConversion` 单次最终摘要结果的轻量 Sink。
class _SingleDigestSink implements Sink<Digest> {
  Digest? value;

  @override
  void add(Digest data) {
    value = data;
  }

  @override
  void close() {}
}

/// 计算内存字节数组的 64 位小写十六进制 SHA-256 摘要。
String computeSha256Hex(Uint8List bytes) => sha256.convert(bytes).toString();

/// 流式分块计算 SHA-256 摘要，避免大文件校验时将全部字节加载至内存。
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

/// 剥离预签名 URL 中的 query 与 fragment（含临时凭据/签名参数），仅保留 scheme/host/port/path 供日志展示。
String redactSignedUploadUrl(String rawUrl) {
  final uri = Uri.tryParse(rawUrl);
  if (uri == null || !uri.hasScheme || uri.host.isEmpty) {
    // 非规范 URI 退化为按首个 `?` 或 `#` 截断，确保不泄露任何查询串。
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

/// 脱敏异常字符串中的预签名 URL 查询串、`X-Amz-*` 签名字段及双引号 ETag，防止敏感信息暴露到 UI 或日志。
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

/// 判断服务端返回的 `ApiException` 是否属于可重试的并发冲突（409/40901）或上游服务瞬态故障（5xx/50301）。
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

/// 根据特性开关与槽位需求为媒体资产选择最佳展示 URL。
///
/// 开关关闭、私有资产或缺少合法 `variants` 时一律回退到 `asset.publicUrl`。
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
