import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  B13_MAX_FILE_SIZE,
  B13_PART_SIZE,
  buildB13UploadInitPayload,
  buildB13UploadReceipt,
  computeBlobSha256Hex,
  decodeBlurHashRgba,
  executeB13MultipartUpload,
  isValidB13FileName,
  isValidB13MimeType,
  isValidB13QuotedEtag,
  isValidB13Sha256,
  isValidMediaBlurHash,
  expectedB13PartCount,
  normalizeB13MimeType,
  parseB13UploadCompleteResponse,
  parseB13UploadInitResponse,
  parseMediaVariants,
  redactSignedUploadUrl,
  redactUploadErrorMessage,
  selectB13MediaPreviewUrl
} from '../app/utils/b13-media-multipart.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const VALID_SHA = 'a'.repeat(64);
const VALID_UPLOAD_ID = '11111111-2222-4333-8444-555555555555';
const BLACK_BLURHASH = 'L00000fQfQfQfQfQfQfQfQfQfQfQ';

test('expectedB13PartCount enforces exact 1..500 MiB bounds and 8 MiB part sizing', () => {
  assert.throws(() => expectedB13PartCount(0), RangeError);
  assert.throws(() => expectedB13PartCount(-1), RangeError);
  assert.throws(() => expectedB13PartCount(B13_MAX_FILE_SIZE + 1), RangeError);

  assert.equal(expectedB13PartCount(1), 1);
  assert.equal(expectedB13PartCount(B13_PART_SIZE), 1);
  assert.equal(expectedB13PartCount(B13_PART_SIZE + 1), 2);
  assert.equal(expectedB13PartCount(B13_MAX_FILE_SIZE), 63);
  assert.equal(B13_MAX_FILE_SIZE - 62 * B13_PART_SIZE, 4194304);
});

test('init payload validation enforces B1.3 filename, mime, sha256, scope and byte limits', () => {
  assert.equal(isValidB13FileName('photo.png'), true);
  assert.equal(isValidB13FileName(''), false);
  assert.equal(isValidB13FileName('.'), false);
  assert.equal(isValidB13FileName('..'), false);
  assert.equal(isValidB13FileName('dir/photo.png'), false);
  assert.equal(isValidB13FileName('dir\\photo.png'), false);
  assert.equal(isValidB13FileName('bad\nname.png'), false);
  assert.equal(isValidB13FileName('你'.repeat(86)), false); // 258 UTF-8 bytes > 255

  assert.equal(isValidB13MimeType('image/jpeg'), true);
  assert.equal(isValidB13MimeType('IMAGE/JPEG'), false);
  assert.equal(isValidB13MimeType('text/plain; charset=utf-8'), false);
  assert.equal(normalizeB13MimeType('Image/PNG; charset=utf-8'), 'image/png');

  assert.equal(isValidB13Sha256(VALID_SHA), true);
  assert.equal(isValidB13Sha256('A'.repeat(64)), false);
  assert.equal(isValidB13Sha256('abc'), false);

  assert.throws(
    () =>
      buildB13UploadInitPayload({
        fileName: 'ok.png',
        mimeType: 'image/png',
        fileSize: 128,
        sha256: VALID_SHA,
        accessScope: 'public',
        altText: 'x'.repeat(501)
      }),
    /500 UTF-8/
  );

  assert.throws(
    () =>
      buildB13UploadInitPayload({
        fileName: 'ok.png',
        mimeType: 'image/png',
        fileSize: 128,
        sha256: VALID_SHA,
        accessScope: 'public',
        description: '你'.repeat(334) // 1002 UTF-8 bytes
      }),
    /1000 UTF-8/
  );

  const built = buildB13UploadInitPayload({
    fileName: 'ok.png',
    mimeType: 'image/png',
    fileSize: 128,
    sha256: VALID_SHA,
    accessScope: 'post',
    altText: '',
    description: 'caption'
  });
  assert.deepEqual(built, {
    file_name: 'ok.png',
    mime_type: 'image/png',
    file_size: 128,
    sha256: VALID_SHA,
    access_scope: 'post',
    description: 'caption'
  });
  assert.equal('alt_text' in built, false);
});

test('parseB13UploadInitResponse enforces local scope lock and strict S3 plan invariants', () => {
  const localPublic = parseB13UploadInitResponse(
    {
      code: 200,
      message: 'upload initialized',
      data: { mode: 'local', upload_path: '/api/v2/media' },
      meta: null
    },
    'public',
    1024
  );
  assert.deepEqual(localPublic, { mode: 'local', upload_path: '/api/v2/media' });

  // Private upload NEVER accepts /api/v2/media
  assert.throws(
    () =>
      parseB13UploadInitResponse(
        {
          code: 200,
          message: 'upload initialized',
          data: { mode: 'local', upload_path: '/api/v2/media' },
          meta: null
        },
        'chat',
        1024
      ),
    /does not match access scope/
  );

  const s3Plan = parseB13UploadInitResponse(
    {
      code: 200,
      message: 'upload initialized',
      data: {
        mode: 's3',
        upload_id: VALID_UPLOAD_ID,
        expires_at: '2099-01-01T00:00:00.000Z',
        part_size: B13_PART_SIZE,
        parts: [
          { part_number: 1, url: 'https://s3.example.invalid/b/k?partNumber=1&X-Amz-Signature=deadbeef' },
          { part_number: 2, url: 'https://s3.example.invalid/b/k?partNumber=2&X-Amz-Signature=cafebabe' }
        ]
      },
      meta: null
    },
    'public',
    B13_PART_SIZE + 5
  );
  assert.equal(s3Plan.mode, 's3');
  if (s3Plan.mode === 's3') {
    assert.equal(s3Plan.parts.length, 2);
  }

  // Out-of-order parts rejected
  assert.throws(
    () =>
      parseB13UploadInitResponse(
        {
          code: 200,
          message: 'upload initialized',
          data: {
            mode: 's3',
            upload_id: VALID_UPLOAD_ID,
            expires_at: '2099-01-01T00:00:00.000Z',
            part_size: B13_PART_SIZE,
            parts: [
              { part_number: 2, url: 'https://s3.example.invalid/p2' },
              { part_number: 1, url: 'https://s3.example.invalid/p1' }
            ]
          },
          meta: null
        },
        'public',
        B13_PART_SIZE + 5
      ),
    /Out-of-order/
  );
});

test('quoted ETag and receipt validation plus URL/ETag redaction', () => {
  assert.equal(isValidB13QuotedEtag('"abc123"'), true);
  assert.equal(isValidB13QuotedEtag('abc123'), false);
  assert.equal(isValidB13QuotedEtag('""'), false);

  assert.throws(
    () => buildB13UploadReceipt([{ part_number: 1, etag: 'unquoted' }], 1),
    /Invalid quoted ETag/
  );
  assert.throws(
    () => buildB13UploadReceipt([{ part_number: 2, etag: '"e2"' }], 1),
    /strictly ordered/
  );

  assert.equal(
    redactSignedUploadUrl('https://s3.example.invalid/bucket/temp/key?X-Amz-Signature=secret123'),
    'https://s3.example.invalid/bucket/temp/key'
  );
  const redacted = redactUploadErrorMessage(
    'PUT https://s3.example.invalid/key?X-Amz-Signature=secret failed with "etag-secret-value"'
  );
  assert.equal(redacted.includes('secret123'), false);
  assert.equal(redacted.includes('secret'), false);
  assert.equal(redacted.includes('etag-secret-value'), false);
});

test('executeB13MultipartUpload supports local fallback without complete calls', async () => {
  let putCalls = 0;
  let completeCalls = 0;
  let localCalls = 0;
  const stages = [];

  const bytes = new Uint8Array([1, 2, 3, 4]);
  const blob = new Blob([bytes], { type: 'image/png' });
  const digest = await computeBlobSha256Hex(blob);
  assert.equal(isValidB13Sha256(digest), true);

  const asset = await executeB13MultipartUpload({
    fileName: 'local-chat.png',
    mimeType: 'image/png',
    fileSize: bytes.byteLength,
    accessScope: 'chat',
    onProgress: p => stages.push(p.stage),
    computeSha256: () => computeBlobSha256Hex(blob),
    initUpload: async () => ({ mode: 'local', upload_path: '/api/v2/media/private' }),
    uploadLocal: async plan => {
      localCalls++;
      assert.equal(plan.upload_path, '/api/v2/media/private');
      return {
        media_id: 901,
        media_type: 'image',
        file_name: 'local-chat.png',
        public_url: '/api/v2/media/901/content',
        file_size: 4,
        mime_type: 'image/png',
        width: 10,
        height: 10,
        duration: null,
        thumbnail_url: null,
        alt_text: null,
        description: null,
        status: 'ready',
        created_at: '2026-05-09T02:30:00.000Z'
      };
    },
    slicePart: async (s, e) => blob.slice(s, e),
    putS3Part: async () => {
      putCalls++;
      return '"unused"';
    },
    completeUpload: async () => {
      completeCalls++;
      throw new Error('must not complete in local mode');
    }
  });

  assert.equal(asset.media_id, 901);
  assert.equal(localCalls, 1);
  assert.equal(putCalls, 0);
  assert.equal(completeCalls, 0);
  assert.deepEqual(stages, ['hashing', 'initializing', 'uploading-local', 'completed']);
});

test('executeB13MultipartUpload uploads 8 MiB S3 parts, retries transient 503, and verifies completion', async () => {
  const totalSize = B13_PART_SIZE + 5;
  const partUploads = [];
  let part2Attempts = 0;

  const expectedAsset = {
    media_id: 600001,
    media_type: 'image',
    file_name: 'hero.png',
    public_url: '/storage/posts/b13/original',
    file_size: totalSize,
    mime_type: 'image/png',
    width: 1600,
    height: 800,
    duration: null,
    thumbnail_url: '/storage/posts/b13/thumb.jpg',
    alt_text: 'hero',
    description: null,
    status: 'ready',
    created_at: '2026-05-09T02:30:00.000Z',
    blurhash: BLACK_BLURHASH,
    variants: {
      thumb: '/storage/posts/b13/thumb.jpg',
      medium: '/storage/posts/b13/medium.jpg',
      original: '/storage/posts/b13/original'
    }
  };

  let receivedCompletePayload;
  const result = await executeB13MultipartUpload({
    fileName: 'hero.png',
    mimeType: 'image/png',
    fileSize: totalSize,
    accessScope: 'public',
    altText: 'hero',
    now: () => Date.parse('2026-05-09T02:00:00.000Z'),
    computeSha256: async () => VALID_SHA,
    initUpload: async req => {
      assert.equal(req.file_size, totalSize);
      return {
        mode: 's3',
        upload_id: VALID_UPLOAD_ID,
        expires_at: '2026-05-09T02:15:00.000Z',
        part_size: B13_PART_SIZE,
        parts: [
          { part_number: 1, url: 'https://s3.example.invalid/p1?X-Amz-Signature=sig1' },
          { part_number: 2, url: 'https://s3.example.invalid/p2?X-Amz-Signature=sig2' }
        ]
      };
    },
    uploadLocal: async () => {
      throw new Error('must not use local mode');
    },
    slicePart: async (start, end) => new Blob([new Uint8Array(end - start)]),
    putS3Part: async (partNumber, _url, chunk) => {
      partUploads.push({ partNumber, size: chunk.size });
      if (partNumber === 2) {
        part2Attempts++;
        if (part2Attempts === 1) {
          throw Object.assign(new Error('transient 503'), { statusCode: 503 });
        }
      }
      return `"etag-p${partNumber}"`;
    },
    completeUpload: async (uploadId, receipt) => {
      assert.equal(uploadId, VALID_UPLOAD_ID);
      receivedCompletePayload = receipt;
      return parseB13UploadCompleteResponse(
        { code: 200, message: 'media uploaded', data: expectedAsset, meta: null },
        'public'
      );
    }
  });

  assert.equal(part2Attempts, 2);
  assert.deepEqual(partUploads, [
    { partNumber: 1, size: B13_PART_SIZE },
    { partNumber: 2, size: 5 },
    { partNumber: 2, size: 5 }
  ]);
  assert.deepEqual(receivedCompletePayload, {
    parts: [
      { part_number: 1, etag: '"etag-p1"' },
      { part_number: 2, etag: '"etag-p2"' }
    ]
  });
  assert.equal(result.blurhash, BLACK_BLURHASH);
  assert.equal(result.variants?.medium, '/storage/posts/b13/medium.jpg');
});

test('executeB13MultipartUpload rejects expired sessions and private preview leakage', async () => {
  await assert.rejects(
    executeB13MultipartUpload({
      fileName: 'expired.png',
      mimeType: 'image/png',
      fileSize: 100,
      accessScope: 'public',
      now: () => Date.parse('2026-05-09T02:20:00.000Z'),
      computeSha256: async () => VALID_SHA,
      initUpload: async () => ({
        mode: 's3',
        upload_id: VALID_UPLOAD_ID,
        expires_at: '2026-05-09T02:15:00.000Z',
        part_size: B13_PART_SIZE,
        parts: [{ part_number: 1, url: 'https://s3.example.invalid/p1' }]
      }),
      uploadLocal: async () => {
        throw new Error('unused');
      },
      slicePart: async () => new Blob([new Uint8Array(100)]),
      putS3Part: async () => '"e1"',
      completeUpload: async () => {
        throw new Error('unused');
      }
    }),
    /expired/
  );

  // Private upload complete response MUST NOT contain blurhash or variants or non-null thumbnail_url
  assert.throws(
    () =>
      parseB13UploadCompleteResponse(
        {
          code: 200,
          message: 'media uploaded',
          meta: null,
          data: {
            media_id: 77,
            media_type: 'image',
            file_name: 'dm.png',
            public_url: '/api/v2/media/77/content',
            file_size: 100,
            mime_type: 'image/png',
            width: 10,
            height: 10,
            duration: null,
            thumbnail_url: null,
            alt_text: null,
            description: null,
            status: 'ready',
            created_at: '2026-05-09T02:30:00.000Z',
            blurhash: BLACK_BLURHASH
          }
        },
        'chat'
      ),
    /Private media receipt violated/
  );
});

test('BlurHash validation, official black vector decoding, and variant selection respect B1.3 gate', () => {
  assert.equal(isValidMediaBlurHash(BLACK_BLURHASH), true);
  assert.equal(isValidMediaBlurHash('K00000fQfQfQfQfQfQfQfQfQfQfQ'), false); // not 4x3 'L'
  assert.equal(isValidMediaBlurHash('L000'), false);

  const blackPixels = decodeBlurHashRgba(BLACK_BLURHASH, 8, 6);
  assert.ok(blackPixels);
  assert.equal(blackPixels.length, 8 * 6 * 4);
  for (let i = 0; i < blackPixels.length; i += 4) {
    assert.equal(blackPixels[i], 0);
    assert.equal(blackPixels[i + 1], 0);
    assert.equal(blackPixels[i + 2], 0);
    assert.equal(blackPixels[i + 3], 255);
  }

  const variants = parseMediaVariants(
    {
      thumb: '/storage/a.thumb.jpg',
      medium: '/storage/a.medium.jpg',
      original: '/storage/a.png'
    },
    { thumbnailUrl: '/storage/a.thumb.jpg', publicUrl: '/storage/a.png', isPrivate: false }
  );
  assert.ok(variants);
  assert.equal(
    parseMediaVariants(
      { thumb: '/storage/other.jpg', medium: '/storage/a.medium.jpg', original: '/storage/a.png' },
      { thumbnailUrl: '/storage/a.thumb.jpg', publicUrl: '/storage/a.png', isPrivate: false }
    ),
    null
  );

  const mediaVm = {
    originalUrl: 'https://cdn.example/storage/a.png',
    thumbnailUrl: 'https://cdn.example/storage/a.thumb.jpg',
    variants: {
      thumb: 'https://cdn.example/storage/a.thumb.jpg',
      medium: 'https://cdn.example/storage/a.medium.jpg',
      original: 'https://cdn.example/storage/a.png'
    }
  };
  assert.equal(selectB13MediaPreviewUrl(mediaVm, 'medium', false), 'https://cdn.example/storage/a.thumb.jpg');
  assert.equal(selectB13MediaPreviewUrl(mediaVm, 'medium', true), 'https://cdn.example/storage/a.medium.jpg');
  assert.equal(selectB13MediaPreviewUrl({ ...mediaVm, privateFileName: 'secret.png' }, 'medium', true), 'https://cdn.example/storage/a.thumb.jpg');
});

test('B1.3 opt-in runtimeConfig flag defaults to false and zh/en b13.media keys match', () => {
  const nuxtConfig = fs.readFileSync(path.join(repoRoot, 'nuxt.config.ts'), 'utf8');
  assert.match(nuxtConfig, /b13MediaMultipartEnabled:\s*false/);

  const zh = JSON.parse(fs.readFileSync(path.join(repoRoot, 'i18n/locales/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(repoRoot, 'i18n/locales/en.json'), 'utf8'));
  assert.deepEqual(Object.keys(zh.b13.media).sort(), Object.keys(en.b13.media).sort());
});
