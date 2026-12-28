import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  B23_DOC_CONTENT_MAX_BYTES,
  B23_DOC_TITLE_MAX_BYTES,
  B23_LANGUAGE_TAGS,
  B23_TRANSLATE_MAX_BYTES,
  classifyB23Error,
  isB23AiReadingEnabled,
  supportsKnowledgeDocuments,
  normalizeB23LanguageTag,
  parseB23ChannelDigestEnvelope,
  parseB23KnowledgeDocDeleteEnvelope,
  parseB23KnowledgeDocDetailEnvelope,
  parseB23KnowledgeDocListEnvelope,
  parseB23PostSummaryEnvelope,
  parseB23TranslateEnvelope,
  validateB23ChannelDigestPayload,
  validateB23KnowledgeDocCreate,
  validateB23KnowledgeDocDeleteQuery,
  validateB23KnowledgeDocListQuery,
  validateB23KnowledgeDocPatch,
  validateB23PostSummaryPayload,
  validateB23TranslatePayload
} from '../app/utils/b23-ai-reading.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('document capability keeps legacy cross-origin APIs compatible until explicitly enabled', () => {
  const origin = 'https://app.example';
  const supports = (apiBase, mode = 'auto', enabled = true) => supportsKnowledgeDocuments({
    apiBase, b23KnowledgeDocumentsEnabled: mode, b23AiReadingEnabled: enabled
  }, origin);
  for (const base of ['', '/gateway', origin, origin + ':443']) assert.equal(supports(base), true);
  for (const base of ['https://api.example', '//other.example', origin + ':3000', 'https://[']) {
    assert.equal(supports(base), false);
  }
  assert.equal(supports('//other.example', true), true);
  assert.equal(supports('//other.example', 'true'), true);
  assert.equal(supports('', true, false), false);
  assert.equal(supports('', 'false'), false);
});

test('B2.3 runtime flag requires explicit true and is enabled in nuxt.config.ts', () => {
  assert.equal(isB23AiReadingEnabled(undefined), false);
  assert.equal(isB23AiReadingEnabled({}), false);
  assert.equal(isB23AiReadingEnabled({ b23AiReadingEnabled: false }), false);
  assert.equal(isB23AiReadingEnabled({ b23AiReadingEnabled: true }), true);

  const configSource = fs.readFileSync(path.join(ROOT, 'nuxt.config.ts'), 'utf8');
  assert.match(configSource, /b23AiReadingEnabled:\s*true/);
});

test('B2.3 language tags normalize case-insensitively and enforce translate limits', () => {
  assert.equal(B23_LANGUAGE_TAGS.length, 12);
  assert.equal(normalizeB23LanguageTag('zh-hans'), 'zh-Hans');
  assert.equal(normalizeB23LanguageTag('ZH-HANT'), 'zh-Hant');
  assert.equal(normalizeB23LanguageTag('EN'), 'en');
  assert.throws(() => normalizeB23LanguageTag('klingon'), /B23_INVALID_LANGUAGE_TAG/);

  const valid = validateB23TranslatePayload({
    text: '  Hello world  ',
    source_language: 'EN',
    target_language: 'zh-hans'
  });
  assert.deepEqual(valid, {
    text: 'Hello world',
    source_language: 'en',
    target_language: 'zh-Hans'
  });

  const tooLong = 'a'.repeat(B23_TRANSLATE_MAX_BYTES + 1);
  assert.throws(
    () => validateB23TranslatePayload({ text: tooLong, target_language: 'en' }),
    /B23_INVALID_TRANSLATE_TEXT/
  );
  assert.throws(
    () => validateB23TranslatePayload({ text: '   ', target_language: 'en' }),
    /B23_INVALID_TRANSLATE_TEXT/
  );
});

test('Post summary & channel digest validators and parsers enforce empty/generated contracts', () => {
  assert.deepEqual(validateB23PostSummaryPayload(7, {}), { include_comments: false });
  assert.deepEqual(
    validateB23ChannelDigestPayload(9, { before_message_id: 100, limit: 25 }),
    { before_message_id: 100, limit: 25 }
  );
  assert.throws(() => validateB23ChannelDigestPayload(9, { limit: 51 }), /B23_INVALID_LIMIT/);

  const translate = parseB23TranslateEnvelope({
    code: 200,
    message: 'ok',
    data: { text: '你好', target_language: 'zh-hans' },
    meta: null
  });
  assert.equal(translate.target_language, 'zh-Hans');

  const emptySummary = parseB23PostSummaryEnvelope({
    code: 200,
    message: 'ok',
    data: { status: 'empty', text: null, sources: [] },
    meta: null
  });
  assert.equal(emptySummary.status, 'empty');

  const generatedSummary = parseB23PostSummaryEnvelope({
    code: 200,
    message: 'ok',
    data: {
      status: 'generated',
      text: 'Summary body',
      sources: [
        { kind: 'post', id: 7 },
        { kind: 'comment', id: 12 }
      ]
    },
    meta: null
  });
  assert.equal(generatedSummary.sources.length, 2);

  assert.throws(
    () =>
      parseB23PostSummaryEnvelope({
        code: 200,
        message: 'ok',
        data: { status: 'empty', text: 'non-null', sources: [] }
      }),
    /B23_INVALID_ENVELOPE/
  );

  const digest = parseB23ChannelDigestEnvelope({
    code: 200,
    message: 'ok',
    data: {
      status: 'generated',
      text: 'Channel key takeaways',
      sources: [{ kind: 'channel_message', id: 44 }]
    },
    meta: null
  });
  assert.equal(digest.sources[0]?.id, 44);
});

test('Group knowledge doc validators, patch minProperties, and response parsers', () => {
  assert.deepEqual(validateB23KnowledgeDocListQuery(3, { before_id: 15, limit: 10 }), {
    before_id: 15,
    limit: 10
  });
  const create = validateB23KnowledgeDocCreate(3, {
    title: '  Onboarding  ',
    content: '  Welcome to the tribe  '
  });
  assert.deepEqual(create, { title: 'Onboarding', content: 'Welcome to the tribe' });

  const overTitle = 'a'.repeat(B23_DOC_TITLE_MAX_BYTES + 1);
  assert.throws(
    () => validateB23KnowledgeDocCreate(3, { title: overTitle, content: 'ok' }),
    /B23_INVALID_DOC_TITLE/
  );
  const overContent = 'a'.repeat(B23_DOC_CONTENT_MAX_BYTES + 1);
  assert.throws(
    () => validateB23KnowledgeDocCreate(3, { title: 'ok', content: overContent }),
    /B23_INVALID_DOC_CONTENT/
  );

  assert.throws(
    () => validateB23KnowledgeDocPatch(3, 5, { revision: 2 }),
    /B23_EMPTY_DOC_PATCH/
  );
  assert.deepEqual(
    validateB23KnowledgeDocPatch(3, 5, { revision: 2, title: 'Updated' }),
    { revision: 2, title: 'Updated' }
  );
  assert.deepEqual(validateB23KnowledgeDocDeleteQuery(3, 5, 4), { revision: 4 });

  const list = parseB23KnowledgeDocListEnvelope({
    code: 200,
    message: 'ok',
    data: [
      {
        doc_id: 5,
        group_id: 3,
        title: 'Onboarding',
        revision: 1,
        created_at: '2026-02-01T00:00:00Z',
        updated_at: '2026-02-01T00:00:00Z'
      }
    ],
    meta: { has_next: true, next_before_id: 5 }
  });
  assert.equal(list.meta.next_before_id, 5);

  const detail = parseB23KnowledgeDocDetailEnvelope({
    code: 200,
    message: 'ok',
    data: {
      doc_id: 5,
      group_id: 3,
      title: 'Onboarding',
      revision: 2,
      content: 'Details',
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-01T00:01:00Z'
    },
    meta: null
  });
  assert.equal(detail.revision, 2);

  assert.deepEqual(
    parseB23KnowledgeDocDeleteEnvelope({ code: 200, message: 'ok', data: { doc_id: 5 } }),
    { doc_id: 5 }
  );
});

test('classifyB23Error distinguishes 404/503 unavailable and 409 conflict', () => {
  assert.equal(classifyB23Error({ statusCode: 404 }), 'unavailable');
  assert.equal(classifyB23Error({ statusCode: 503 }), 'unavailable');
  assert.equal(classifyB23Error({ data: { code: 40401 } }), 'unavailable');
  assert.equal(classifyB23Error({ data: { code: 50301 } }), 'unavailable');
  assert.equal(classifyB23Error({ statusCode: 409 }), 'conflict');
  assert.equal(classifyB23Error({ data: { code: 40901 } }), 'conflict');
  assert.equal(classifyB23Error({ statusCode: 403 }), 'forbidden');
});

test('zh and en i18n catalogs have symmetric b23 keys', () => {
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n/locales/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n/locales/en.json'), 'utf8'));
  const flatten = (obj, prefix = '') =>
    Object.entries(obj).flatMap(([key, val]) =>
      val && typeof val === 'object' ? flatten(val, `${prefix}${key}.`) : [`${prefix}${key}`]
    );
  assert.deepEqual(flatten(zh.b23).sort(), flatten(en.b23).sort());
});
