import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicShareTarget, readShareSummary, shareOrigin } from '../app/utils/public-share.ts';

test('only four exact detail routes can enter the anonymous page or be resumed after login', () => {
  for (const [path, type, id] of [
    ['/zh/tweet/9007199254740993', 'post', '9007199254740993'],
    ['/en/user/13/profile/', 'user', '13'],
    ['/groups/quiet-cats', 'group', 'quiet-cats'],
    ['/tags/%E7%8C%AB', 'tag', '猫']
  ]) {
    const target = publicShareTarget(path);
    assert.equal(target.type, type);
    assert.equal(target.id, id);
    assert.deepEqual(publicShareTarget(target.path), target);
  }
  for (const path of [null, ['/tweet/1'], '//outside.test', 'https://outside.test', '/auth/login',
    '/en/groups/invite/secrets', '/groups/my', '/groups/%64iscover', '/groups/Team/posts/17',
    '/user/3/notifications', '/tweet/search/name', '/tweet/0', '/tweet/01', '/tweet/1?token=x',
    '/zh/zh/tweet/7', '/tags/%2E%2E', '/groups/..', '/tags/%5C', '/tags/%2F', '/tags/%252F',
    '/tags/%20', '/tags/%00', '/groups/bad%', '/tags/tag#frag']) {
    assert.equal(publicShareTarget(path), null, String(path));
  }
});

test('only the requested public text is projected, never credentials or media fields', () => {
  const target = publicShareTarget('/tweet/7');
  const data = { type: 'post', id: '7', title: 'A', description: 'B',
    image: 'https://private.example/a', url: 'https://private.example/b', extra: 'secret' };
  assert.deepEqual(readShareSummary({ code: 200, data }, target), { title: 'A', description: 'B' });
  for (const value of [null, { code: 40401, data }, { code: 200, data: null },
    ...[{ type: 'group' }, { id: '8' }, { title: '' }, { description: [] }]
      .map(patch => ({ code: 200, data: { ...data, ...patch } }))]) {
    assert.equal(readShareSummary(value, target), null);
  }
  assert.ok(readShareSummary({ code: 200, data: { ...data, type: 'tag', id: 'Rust' } },
    publicShareTarget('/tags/rust')));
});

test('canonical URLs use a site origin, never the API URL', () => {
  assert.equal(shareOrigin('', 'https://site.test'), 'https://site.test');
  assert.equal(shareOrigin('https://site.test:443/', 'http://internal'), 'https://site.test');
  for (const value of ['file:///tmp/example', 'https://user@site.test', 'https://site.test/path',
    'https://site.test?key=a', '//outside.test']) assert.throws(() => shareOrigin(value, 'https://site.test'));
});
