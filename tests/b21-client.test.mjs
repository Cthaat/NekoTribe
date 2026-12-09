import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  B21_BOOKMARK_ICON_KEYS,
  buildMyBookmarksCollectionQuery,
  buildPostRevisionsQuery,
  isB21BookmarksRevisionsEnabled,
  isB21ConflictError,
  isB21UnavailableError,
  normalizePostRevisionsEnvelope,
  validateBookmarkCollectionInput
} from '../app/utils/b21-bookmarks-revisions.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
}

function flattenKeys(obj, prefix = '') {
  return Object.keys(obj).flatMap(key => {
    const next = prefix ? `${prefix}.${key}` : key;
    const value = obj[key];
    return value && typeof value === 'object' && !Array.isArray(value)
      ? flattenKeys(value, next)
      : [next];
  });
}

test('isB21BookmarksRevisionsEnabled defaults off and enables only on explicit opt-in values', () => {
  assert.equal(isB21BookmarksRevisionsEnabled(undefined), false);
  assert.equal(isB21BookmarksRevisionsEnabled(null), false);
  assert.equal(isB21BookmarksRevisionsEnabled(false), false);
  assert.equal(isB21BookmarksRevisionsEnabled('false'), false);
  assert.equal(isB21BookmarksRevisionsEnabled('0'), false);
  assert.equal(isB21BookmarksRevisionsEnabled('yes'), false);
  assert.equal(isB21BookmarksRevisionsEnabled(true), true);
  assert.equal(isB21BookmarksRevisionsEnabled('true'), true);
  assert.equal(isB21BookmarksRevisionsEnabled('1'), true);
  assert.equal(isB21BookmarksRevisionsEnabled(1), true);
});

test('nuxt.config.ts defaults runtimeConfig.public.b21BookmarksRevisionsEnabled to false', () => {
  const configText = fs.readFileSync(path.join(repoRoot, 'nuxt.config.ts'), 'utf8');
  assert.match(configText, /b21BookmarksRevisionsEnabled:\s*false\b/);
});

test('validateBookmarkCollectionInput enforces OpenAPI limits and normalization rules', () => {
  assert.deepEqual(validateBookmarkCollectionInput({}, 'create'), {
    ok: false,
    errorCode: 'NAME_REQUIRED'
  });
  assert.deepEqual(validateBookmarkCollectionInput({ name: '   ' }, 'create'), {
    ok: false,
    errorCode: 'NAME_REQUIRED'
  });
  assert.deepEqual(validateBookmarkCollectionInput({}, 'update'), {
    ok: false,
    errorCode: 'EMPTY_PATCH'
  });

  // 40 emoji characters count as 40 Unicode code points (must pass), 41 must fail
  const fortyEmoji = '🐱'.repeat(40);
  const fortyOneEmoji = '🐱'.repeat(41);
  assert.deepEqual(validateBookmarkCollectionInput({ name: `  ${fortyEmoji}  ` }, 'create'), {
    ok: true,
    value: { name: fortyEmoji }
  });
  assert.deepEqual(validateBookmarkCollectionInput({ name: fortyOneEmoji }, 'create'), {
    ok: false,
    errorCode: 'NAME_TOO_LONG'
  });

  // 160 code points description passes, empty trims to null, 161 fails
  const maxDesc = 'a'.repeat(160);
  assert.deepEqual(
    validateBookmarkCollectionInput({ name: 'Design', description: ` ${maxDesc} ` }, 'create'),
    {
      ok: true,
      value: { name: 'Design', description: maxDesc }
    }
  );
  assert.deepEqual(
    validateBookmarkCollectionInput({ name: 'Design', description: '   ' }, 'create'),
    {
      ok: true,
      value: { name: 'Design', description: null }
    }
  );
  assert.deepEqual(
    validateBookmarkCollectionInput({ name: 'Design', description: 'a'.repeat(161) }, 'create'),
    {
      ok: false,
      errorCode: 'DESCRIPTION_TOO_LONG'
    }
  );

  // Control characters rejected
  assert.deepEqual(
    validateBookmarkCollectionInput({ name: 'Bad\nName' }, 'create'),
    { ok: false, errorCode: 'CONTROL_CHARS' }
  );

  // Icon key enum & sort order bounds
  for (const icon of B21_BOOKMARK_ICON_KEYS) {
    assert.deepEqual(validateBookmarkCollectionInput({ icon_key: icon }, 'update'), {
      ok: true,
      value: { icon_key: icon }
    });
  }
  assert.deepEqual(
    validateBookmarkCollectionInput({ icon_key: /** @type {any} */ ('star') }, 'update'),
    { ok: false, errorCode: 'INVALID_ICON' }
  );
  assert.deepEqual(validateBookmarkCollectionInput({ sort_order: -100001 }, 'update'), {
    ok: false,
    errorCode: 'INVALID_SORT_ORDER'
  });
  assert.deepEqual(validateBookmarkCollectionInput({ sort_order: 100001 }, 'update'), {
    ok: false,
    errorCode: 'INVALID_SORT_ORDER'
  });
  assert.deepEqual(validateBookmarkCollectionInput({ sort_order: -100000 }, 'update'), {
    ok: true,
    value: { sort_order: -100000 }
  });
});

test('buildMyBookmarksCollectionQuery maps all, unassigned, and collection id cleanly', () => {
  assert.deepEqual(buildMyBookmarksCollectionQuery({ page: 2, pageSize: 12, filter: 'all' }), {
    page: 2,
    page_size: 12
  });
  assert.deepEqual(buildMyBookmarksCollectionQuery({ page: 1, pageSize: 12, filter: 'unassigned' }), {
    page: 1,
    page_size: 12,
    collection_id: 'unassigned'
  });
  assert.deepEqual(buildMyBookmarksCollectionQuery({ page: 1, pageSize: 20, filter: 42 }), {
    page: 1,
    page_size: 20,
    collection_id: 42
  });
  assert.deepEqual(buildMyBookmarksCollectionQuery({ filter: 0 }), {});
});

test('buildPostRevisionsQuery and normalizePostRevisionsEnvelope handle keyset pagination', () => {
  assert.deepEqual(buildPostRevisionsQuery({}), { limit: 20 });
  assert.deepEqual(buildPostRevisionsQuery({ limit: 200, beforeRevisionNo: 9 }), {
    limit: 50,
    before_revision_no: 9
  });
  assert.deepEqual(buildPostRevisionsQuery({ limit: 0, beforeRevisionNo: -1 }), {
    limit: 1
  });

  const page = normalizePostRevisionsEnvelope({
    data: [
      {
        revision_no: 5,
        content: 'Previous body',
        markdown: '## Previous body',
        archived_at: '2026-12-08T10:00:00Z'
      },
      {
        revision_no: 4,
        content: null,
        markdown: null,
        archived_at: '2026-12-07T10:00:00Z'
      }
    ],
    meta: {
      has_next: true,
      next_before_revision_no: 4
    }
  });

  assert.equal(page.hasNext, true);
  assert.equal(page.nextBeforeRevisionNo, 4);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].revision_no, 5);
  assert.equal(page.items[1].content, null);
  assert.throws(() => normalizePostRevisionsEnvelope({ data: null, meta: null }));
});

test('error helpers identify 404/503 unavailable and 409 conflict states', () => {
  assert.equal(isB21UnavailableError({ statusCode: 503 }), true);
  assert.equal(isB21UnavailableError({ data: { code: 40401 } }), true);
  assert.equal(isB21UnavailableError({ statusCode: 400 }), false);
  assert.equal(isB21ConflictError({ statusCode: 409 }), true);
  assert.equal(isB21ConflictError({ data: { code: 40901 } }), true);
});

test('b21 i18n keys in zh and en catalogs are 100% symmetric', () => {
  const zh = readJson('i18n/locales/zh.json');
  const en = readJson('i18n/locales/en.json');
  assert.ok(zh.b21 && typeof zh.b21 === 'object');
  assert.ok(en.b21 && typeof en.b21 === 'object');
  const zhKeys = flattenKeys(zh.b21, 'b21').sort();
  const enKeys = flattenKeys(en.b21, 'b21').sort();
  assert.deepEqual(zhKeys, enKeys);
});
