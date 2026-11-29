import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchModule } from './helpers/global-search.mjs';

const { visibleSources } = await searchModule("export { visibleSources } from './server/services/v2/global-search/sources'");

test('source queries use viewer binds, literal LIKE binds and the source visibility predicate', async () => {
  const queried = [];
  const closed = [];
  const db = {
    async execute(sql, binds, options) {
      assert.equal(binds.viewer, 17);
      assert.equal(options.resultSet, true);
      assert.match(sql, /n_user_blocks/);
      assert.match(sql, /n_user_mutes/);
      assert.match(sql, /is_active = 1/);
      queried.push(sql);
      if ('pattern' in binds) {
        assert.equal(binds.pattern, String.raw`%\%\_\\%`);
        assert.match(sql, /LIKE :pattern ESCAPE/);
      }
      return { resultSet: {
        async getRows(size) { assert.equal(size, 32); return []; },
        async close() { closed.push(sql); }
      } };
    }
  };
  for await (const row of visibleSources(db, 17, 'all', { term: '%_\\' })) assert.fail(row.id);
  assert.deepEqual(closed, queried);
  assert.equal(queried.length, 4);
  assert.match(queried[0], /fn_can_view_post\(:viewer, p.post_id\)/);
  assert.match(queried[1], /v_user_profile_public/);
  assert.match(queried[2], /fn_can_view_group\(:viewer, g.group_id\)/);
  assert.match(queried[3], /n_post_tags/);
  assert.match(queried[3], /fn_can_view_post\(:viewer, p.post_id\)/);
});

test('rechecking event IDs binds the public reader and closes its cursor on early exit', async () => {
  let closed = false;
  const db = {
    async execute(sql, binds) {
      assert.match(sql, /IN \(:id0\)/);
      assert.deepEqual(binds, { viewer: null, id0: '7' });
      return { resultSet: {
        async getRows() { return [{ ID: '7', LABEL: 'Cafe\u0301', ANONYMOUS: 1 }]; },
        async close() { closed = true; }
      } };
    }
  };
  for await (const source of visibleSources(db, null, 'users', { ids: ['7'] })) {
    assert.deepEqual(source, { kind: 'users', id: '7', labels: ['Café'], anonymous: true });
    break;
  }
  assert.equal(closed, true);
});
