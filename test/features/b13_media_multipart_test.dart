import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nekotribe/core/auth/token_store.dart';
import 'package:nekotribe/core/config/app_config.dart';
import 'package:nekotribe/core/network/api_client.dart';
import 'package:nekotribe/core/network/api_exception.dart';
import 'package:nekotribe/features/media/data/b13_media_upload_api.dart';
import 'package:nekotribe/features/media/data/media_api.dart';
import 'package:nekotribe/features/media/domain/b13_media_multipart.dart';
import 'package:nekotribe/features/media/presentation/b13_media_widgets.dart';
import 'package:nekotribe/features/posts/domain/post_models.dart';
import 'package:nekotribe/features/posts/presentation/post_card.dart';
import 'package:nekotribe/features/users/domain/user_models.dart';
import 'package:nekotribe/shared/i18n/app_localizations.dart';
import 'package:nekotribe/shared/providers/providers.dart';

const _validSha =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const _validUploadId = '11111111-2222-4333-8444-555555555555';
const _blackBlurHash = 'L00000fQfQfQfQfQfQfQfQfQfQfQ';

void main() {
  test('expectedB13PartCount validates exact 1..500 MiB boundaries', () {
    expect(() => expectedB13PartCount(0), throwsRangeError);
    expect(() => expectedB13PartCount(-1), throwsRangeError);
    expect(
      () => expectedB13PartCount(kB13MaxFileSize + 1),
      throwsRangeError,
    );
    expect(expectedB13PartCount(1), 1);
    expect(expectedB13PartCount(kB13PartSize), 1);
    expect(expectedB13PartCount(kB13PartSize + 1), 2);
    expect(expectedB13PartCount(kB13MaxFileSize), 63);
    expect(kB13MaxFileSize - 62 * kB13PartSize, 4194304);
  });

  test('init request validation, redaction, and BlurHash decoding', () {
    expect(isValidB13FileName('photo.png'), isTrue);
    expect(isValidB13FileName('.'), isFalse);
    expect(isValidB13FileName('..'), isFalse);
    expect(isValidB13FileName('a/b.png'), isFalse);
    expect(isValidB13FileName('你' * 86), isFalse);

    expect(isValidB13MimeType('image/jpeg'), isTrue);
    expect(isValidB13MimeType('IMAGE/JPEG'), isFalse);
    expect(normalizeB13MimeType('Image/PNG; charset=utf-8'), 'image/png');

    expect(
      () => B13UploadInitRequest(
        fileName: 'ok.png',
        mimeType: 'image/png',
        fileSize: 64,
        sha256: _validSha,
        accessScope: B13AccessScope.public,
        altText: 'a' * 501,
      ).toJson(),
      throwsFormatException,
    );

    expect(
      redactSignedUploadUrl(
        'https://s3.example.invalid/bucket/temp/k?X-Amz-Signature=deadbeef',
      ),
      'https://s3.example.invalid/bucket/temp/k',
    );
    final sanitized = redactUploadError(
      'PUT https://s3.example.invalid/k?X-Amz-Signature=secret failed "etag-secret"',
    );
    expect(sanitized.contains('secret'), isFalse);
    expect(sanitized.contains('etag-secret'), isFalse);

    expect(isValidMediaBlurHash(_blackBlurHash), isTrue);
    expect(isValidMediaBlurHash('K00000fQfQfQfQfQfQfQfQfQfQfQ'), isFalse);
    final pixels = decodeBlurHashRgba(_blackBlurHash, width: 8, height: 6);
    expect(pixels, isNotNull);
    expect(pixels!.length, 8 * 6 * 4);
    for (var i = 0; i < pixels.length; i += 4) {
      expect(pixels[i], 0);
      expect(pixels[i + 1], 0);
      expect(pixels[i + 2], 0);
      expect(pixels[i + 3], 255);
    }
  });

  test('V2MediaAsset and selectB13MediaUrl isolate public vs private previews', () {
    final publicAsset = V2MediaAsset.fromJson({
      'media_id': 12,
      'media_type': 'image',
      'file_name': 'hero.png',
      'public_url': '/storage/posts/hero.png',
      'file_size': 2048,
      'mime_type': 'image/png',
      'thumbnail_url': '/storage/posts/hero.thumb.jpg',
      'status': 'ready',
      'created_at': '2026-05-09T02:30:00.000Z',
      'blurhash': _blackBlurHash,
      'variants': {
        'thumb': '/storage/posts/hero.thumb.jpg',
        'medium': '/storage/posts/hero.medium.jpg',
        'original': '/storage/posts/hero.png',
      },
    });
    expect(publicAsset.blurhash, _blackBlurHash);
    expect(publicAsset.variants?.medium, '/storage/posts/hero.medium.jpg');
    expect(
      selectB13MediaUrl(
        publicAsset,
        slot: B13MediaVariantSlot.medium,
        enabled: false,
      ),
      '/storage/posts/hero.png',
    );
    expect(
      selectB13MediaUrl(
        publicAsset,
        slot: B13MediaVariantSlot.medium,
        enabled: true,
      ),
      '/storage/posts/hero.medium.jpg',
    );

    final privateAsset = V2MediaAsset.fromJson({
      'media_id': 99,
      'media_type': 'image',
      'file_name': 'dm.png',
      'public_url': '/api/v2/media/99/content',
      'file_size': 512,
      'mime_type': 'image/png',
      'thumbnail_url': null,
      'status': 'ready',
      'created_at': '2026-05-09T02:30:00.000Z',
      'blurhash': _blackBlurHash,
      'variants': {
        'thumb': '/storage/x.jpg',
        'medium': '/storage/x.jpg',
        'original': '/api/v2/media/99/content',
      },
    });
    expect(privateAsset.blurhash, isNull);
    expect(privateAsset.variants, isNull);
  });

  test('local upload mode uses scope-locked endpoint with zero complete calls', () async {
    final calls = <String>[];
    var completeCalled = false;
    var s3PutCalled = false;
    final harness = _createB13Harness(
      onApiRequest: (options, _) {
        calls.add(options.path);
        if (options.path == '/api/v2/media/uploads/init') {
          return _jsonResponse(200, {
            'code': 200,
            'message': 'upload initialized',
            'meta': null,
            'data': {
              'mode': 'local',
              'upload_path': '/api/v2/media/private',
            },
          });
        }
        if (options.path == '/api/v2/media/uploads/$_validUploadId/complete') {
          completeCalled = true;
        }
        return _jsonResponse(200, {
          'code': 200,
          'message': 'media uploaded',
          'meta': null,
          'data': {
            'media_id': 501,
            'media_type': 'image',
            'file_name': 'chat.png',
            'public_url': '/api/v2/media/501/content',
            'file_size': 4,
            'mime_type': 'image/png',
            'thumbnail_url': null,
            'status': 'ready',
            'created_at': '2026-05-09T02:30:00.000Z',
          },
        });
      },
      onS3Request: (_, _) {
        s3PutCalled = true;
        return ResponseBody.fromBytes([], 200);
      },
    );

    final stages = <B13UploadStage>[];
    final asset = await harness.b13Api.uploadBytes(
      bytes: Uint8List.fromList([1, 2, 3, 4]),
      fileName: 'chat.png',
      mimeType: 'image/png',
      accessScope: B13AccessScope.chat,
      onProgress: (p) => stages.add(p.stage),
    );
    expect(asset.mediaId, 501);
    expect(asset.privateContentPath, '/api/v2/media/501/content');
    expect(s3PutCalled, isFalse);
    expect(completeCalled, isFalse);
    expect(calls, ['/api/v2/media/uploads/init', '/api/v2/media/private']);
    expect(stages, [
      B13UploadStage.hashing,
      B13UploadStage.initializing,
      B13UploadStage.uploadingLocal,
      B13UploadStage.completed,
    ]);
  });

  test(
    'S3 multipart upload slices 8 MiB chunks, omits auth headers, retries 503, and completes',
    () async {
      final totalSize = kB13PartSize + 16;
      final payload = Uint8List(totalSize);
      payload[totalSize - 1] = 42;
      final expectedSha = computeSha256Hex(payload);

      final s3PutLengths = <int>[];
      var part2Attempt = 0;
      Map<String, dynamic>? initBody;
      Map<String, dynamic>? completeBody;

      final harness = _createB13Harness(
        now: () => DateTime.utc(2026, 5, 9, 2, 0),
        onApiRequest: (options, rawBytes) {
          if (options.path == '/api/v2/media/uploads/init') {
            initBody =
                jsonDecode(utf8.decode(rawBytes)) as Map<String, dynamic>;
            return _jsonResponse(200, {
              'code': 200,
              'message': 'upload initialized',
              'meta': null,
              'data': {
                'mode': 's3',
                'upload_id': _validUploadId,
                'expires_at': '2026-05-09T02:15:00.000Z',
                'part_size': kB13PartSize,
                'parts': [
                  {
                    'part_number': 1,
                    'url': 'https://s3.example.invalid/temp/p1?X-Amz-Signature=s1',
                  },
                  {
                    'part_number': 2,
                    'url': 'https://s3.example.invalid/temp/p2?X-Amz-Signature=s2',
                  },
                ],
              },
            });
          }
          expect(options.path, '/api/v2/media/uploads/$_validUploadId/complete');
          completeBody =
              jsonDecode(utf8.decode(rawBytes)) as Map<String, dynamic>;
          return _jsonResponse(200, {
            'code': 200,
            'message': 'media uploaded',
            'meta': null,
            'data': {
              'media_id': 777,
              'media_type': 'image',
              'file_name': 'hero.png',
              'public_url': '/storage/posts/777/original',
              'file_size': totalSize,
              'mime_type': 'image/png',
              'width': 1600,
              'height': 800,
              'duration': null,
              'thumbnail_url': '/storage/posts/777/thumb.jpg',
              'alt_text': 'hero alt',
              'description': null,
              'status': 'ready',
              'created_at': '2026-05-09T02:01:00.000Z',
              'blurhash': _blackBlurHash,
              'variants': {
                'thumb': '/storage/posts/777/thumb.jpg',
                'medium': '/storage/posts/777/medium.jpg',
                'original': '/storage/posts/777/original',
              },
            },
          });
        },
        onS3Request: (options, bytes) {
          expect(options.method, 'PUT');
          expect(options.followRedirects, isFalse);
          expect(options.headers.containsKey('Authorization'), isFalse);
          expect(options.headers[Headers.contentLengthHeader], bytes.length);
          expect(options.extra['withCredentials'], isFalse);
          s3PutLengths.add(bytes.length);
          if (options.uri.path.endsWith('/p2')) {
            part2Attempt++;
            if (part2Attempt == 1) {
              return ResponseBody.fromString('Service Unavailable', 503);
            }
            return ResponseBody.fromString(
              '',
              200,
              headers: {
                'etag': ['"etag-part-2"'],
              },
            );
          }
          return ResponseBody.fromString(
            '',
            200,
            headers: {
              'etag': ['"etag-part-1"'],
            },
          );
        },
      );

      final asset = await harness.b13Api.uploadBytes(
        bytes: payload,
        fileName: 'hero.png',
        mimeType: 'image/png',
        altText: 'hero alt',
        accessScope: B13AccessScope.public,
      );

      expect(initBody?['sha256'], expectedSha);
      expect(initBody?['file_size'], totalSize);
      expect(initBody?['access_scope'], 'public');
      expect(part2Attempt, 2);
      expect(s3PutLengths, [kB13PartSize, 16, 16]);
      expect(completeBody, {
        'parts': [
          {'part_number': 1, 'etag': '"etag-part-1"'},
          {'part_number': 2, 'etag': '"etag-part-2"'},
        ],
      });
      expect(asset.mediaId, 777);
      expect(asset.blurhash, _blackBlurHash);
      expect(asset.variants?.medium, '/storage/posts/777/medium.jpg');
    },
  );

  test('S3 upload rejects expired deadline before part PUT', () async {
    var putCalled = false;
    final harness = _createB13Harness(
      now: () => DateTime.utc(2026, 5, 9, 2, 20),
      onApiRequest: (_, _) => _jsonResponse(200, {
        'code': 200,
        'message': 'upload initialized',
        'meta': null,
        'data': {
          'mode': 's3',
          'upload_id': _validUploadId,
          'expires_at': '2026-05-09T02:15:00.000Z',
          'part_size': kB13PartSize,
          'parts': [
            {'part_number': 1, 'url': 'https://s3.example.invalid/p1'},
          ],
        },
      }),
      onS3Request: (_, _) {
        putCalled = true;
        return ResponseBody.fromString('', 200, headers: {'etag': ['"e1"']});
      },
    );

    await expectLater(
      harness.b13Api.uploadBytes(
        bytes: Uint8List.fromList([1, 2, 3]),
        fileName: 'expired.png',
        mimeType: 'image/png',
        accessScope: B13AccessScope.public,
      ),
      throwsA(isA<ApiException>().having((e) => e.code, 'code', 40401)),
    );
    expect(putCalled, isFalse);
  });

  testWidgets('B13UploadProgressBanner renders S3 status, retry, and cancel in zh & en', (
    tester,
  ) async {
    var retried = false;
    var cancelled = false;
    const progress = B13UploadProgress(
      stage: B13UploadStage.failed,
      fileName: 'video.mp4',
      mode: 's3',
      completedParts: 1,
      totalParts: 2,
      bytesSent: kB13PartSize,
      totalBytes: kB13PartSize * 2,
      errorMessage: 'HTTP 503',
      retryable: true,
    );

    await tester.pumpWidget(
      _wrapLocalizedApp(
        locale: const Locale('zh'),
        child: Scaffold(
          body: B13UploadProgressBanner(
            progress: progress,
            onCancel: () => cancelled = true,
            onRetry: () => retried = true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('video.mp4'), findsOneWidget);
    expect(find.text('S3 直传'), findsOneWidget);
    expect(find.text('50%'), findsOneWidget);

    await tester.tap(find.byTooltip('重试上传'));
    await tester.tap(find.byTooltip('取消上传'));
    expect(retried, isTrue);
    expect(cancelled, isTrue);

    await tester.pumpWidget(
      _wrapLocalizedApp(
        locale: const Locale('en'),
        child: const Scaffold(
          body: B13UploadProgressBanner(
            progress: B13UploadProgress(
              stage: B13UploadStage.uploadingParts,
              fileName: 'photo.png',
              mode: 's3',
              completedParts: 2,
              totalParts: 4,
              bytesSent: kB13PartSize * 2,
              totalBytes: kB13PartSize * 4,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('S3 Direct'), findsOneWidget);
    expect(find.textContaining('Uploading part 2 / 4'), findsOneWidget);
  });

  testWidgets('B13BlurHashPlaceholder and B13UploadStatusSheet render & dismiss safely', (
    tester,
  ) async {
    await tester.pumpWidget(
      _wrapLocalizedApp(
        locale: const Locale('en'),
        child: const Scaffold(
          body: Column(
            children: [
              SizedBox(
                width: 120,
                height: 80,
                child: B13BlurHashPlaceholder(blurhash: _blackBlurHash),
              ),
              Expanded(
                child: B13UploadStatusSheet(
                  progress: B13UploadProgress(
                    stage: B13UploadStage.completing,
                    fileName: 'photo.png',
                    mode: 'local',
                    completedParts: 1,
                    totalParts: 1,
                    bytesSent: 1024,
                    totalBytes: 1024,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Multipart Media Upload'), findsOneWidget);
    expect(find.text('Local Upload'), findsOneWidget);
    await tester.tap(find.byTooltip('Close'));
    await tester.pumpAndSettle();
  });

  testWidgets('PostCard respects opt-in b13MediaMultipartEnabledProvider toggle', (
    tester,
  ) async {
    final post = V2Post(
      postId: 500,
      author: _user,
      content: 'b13 card',
      postType: 'normal',
      visibility: 'public',
      language: 'en',
      location: '',
      media: [
        V2MediaAsset.fromJson({
          'media_id': 9,
          'media_type': 'image',
          'file_name': 'sample.png',
          'public_url': '/storage/posts/sample.png',
          'file_size': 1024,
          'mime_type': 'image/png',
          'thumbnail_url': '/storage/posts/sample.thumb.jpg',
          'status': 'ready',
          'created_at': '2026-05-09T02:30:00.000Z',
          'blurhash': _blackBlurHash,
          'variants': {
            'thumb': '/storage/posts/sample.thumb.jpg',
            'medium': '/storage/posts/sample.medium.jpg',
            'original': '/storage/posts/sample.png',
          },
        }),
      ],
      tags: const [],
      mentions: const [],
      stats: V2PostStats(
        likesCount: 0,
        commentsCount: 0,
        repliesCount: 0,
        retweetsCount: 0,
        viewsCount: 0,
        engagementScore: 0,
      ),
      viewerState: V2ViewerPostState(
        isLiked: false,
        isBookmarked: false,
        canDelete: false,
      ),
      createdAt: '2026-05-09T02:30:00.000Z',
      updatedAt: '2026-05-09T02:30:00.000Z',
    );

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          appConfigBundleProvider.overrideWithValue(_testBundle),
          appConfigInitialProvider.overrideWithValue(_testConfig),
          b13MediaMultipartEnabledProvider.overrideWithValue(true),
        ],
        child: _wrapLocalizedApp(
          locale: const Locale('en'),
          child: Scaffold(body: SingleChildScrollView(child: PostCard(post: post))),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('b13 card'), findsOneWidget);
  });
}

Widget _wrapLocalizedApp({required Locale locale, required Widget child}) {
  return MaterialApp(
    locale: locale,
    supportedLocales: const [Locale('zh'), Locale('en')],
    localizationsDelegates: const [
      AppLocalizationsDelegate(),
      GlobalMaterialLocalizations.delegate,
      GlobalWidgetsLocalizations.delegate,
      GlobalCupertinoLocalizations.delegate,
    ],
    home: child,
  );
}

ResponseBody _jsonResponse(int status, Map<String, Object?> data) =>
    ResponseBody.fromString(
      jsonEncode(data),
      status,
      headers: {
        Headers.contentTypeHeader: ['application/json'],
      },
    );

({B13MediaUploadApi b13Api}) _createB13Harness({
  required ResponseBody Function(RequestOptions, List<int>) onApiRequest,
  required ResponseBody Function(RequestOptions, List<int>) onS3Request,
  DateTime Function()? now,
}) {
  final apiDio = Dio()..httpClientAdapter = _CallbackAdapter(onApiRequest);
  final s3Dio = Dio(
    BaseOptions(followRedirects: false, validateStatus: (_) => true),
  )..httpClientAdapter = _CallbackAdapter(onS3Request);
  final client = ApiClient(
    config: _testConfig,
    tokenStore: _TokenStore(),
    dio: apiDio,
  );
  addTearDown(client.dispose);
  addTearDown(s3Dio.close);
  return (
    b13Api: B13MediaUploadApi(
      client,
      MediaApi(client),
      unsignedDio: s3Dio,
      now: now,
    ),
  );
}

class _CallbackAdapter implements HttpClientAdapter {
  _CallbackAdapter(this.handler);

  final ResponseBody Function(RequestOptions, List<int>) handler;

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    final bytes = requestStream == null
        ? const <int>[]
        : await requestStream.expand((chunk) => chunk).toList();
    return handler(options, bytes);
  }

  @override
  void close({bool force = false}) {}
}

class _TokenStore extends TokenStore {
  TokenPair _pair = const TokenPair(
    accessToken: 'current-access',
    refreshToken: 'current-refresh',
    sessionId: 'current-session',
  );

  @override
  Future<TokenPair?> read() async => _pair;

  @override
  Future<bool> writeIfCurrent(TokenPair pair, int expectedRevision) async {
    if (revision != expectedRevision) return false;
    _pair = pair;
    return true;
  }

  @override
  Future<String> deviceFingerprint() async => 'fingerprint';
}

const _testConfig = AppConfig(
  apiBaseUrl: 'https://example.test',
  wsBaseUrl: 'wss://example.test',
  storageBaseUrl: 'https://assets.example.test',
);

const _testBundle = AppConfigBundle(defaults: _testConfig, presets: []);

final _user = V2PublicUser(
  userId: 1,
  username: 'edge',
  displayName: 'Edge',
  avatarUrl: '',
  bio: '',
  location: '',
  website: '',
  isVerified: 0,
  followersCount: 0,
  followingCount: 0,
  postsCount: 0,
  likesCount: 0,
  relationship: V2Relationship(
    isSelf: false,
    isFollowing: false,
    isBlocked: false,
    isBlocking: false,
    relation: 'none',
  ),
  onlineStatus: 'offline',
);
