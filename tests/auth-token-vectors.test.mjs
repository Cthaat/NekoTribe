// Real Nuxt middleware and JWT verifier, isolated Oracle update/clock only.
// No HTTP server, network, database, environment file, or real credentials.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { createEvent } from 'h3';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const vectors = JSON.parse(readFileSync(new URL('../specifications/scenarios/auth-tokens.json', import.meta.url)));
const compiled = await build({
  stdin: { contents: `export {default as middleware} from './server/middleware/auth';
    export {verifyV2SessionToken} from './server/utils/auth-session-token';`, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{ name: 'token-vector-clock', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => {
      if (isBuiltin(args.path)) return { path: args.path, external: true };
      if (args.path.startsWith('file:')) return { path: args.path, external: true };
      if (args.path === '#imports' || args.path === 'jsonwebtoken') return { path: args.path, namespace: 'vector-stub' };
      if (args.path.startsWith('~/')) return builder.resolve('./' + args.path.slice(2), { resolveDir: root, kind: args.kind });
      if (!args.path.startsWith('.') && !args.path.startsWith(root)) return { path: pathToFileURL(require.resolve(args.path)).href, external: true };
    });
    builder.onLoad({ filter: /.*/, namespace: 'vector-stub' }, args => ({
      contents: args.path === '#imports'
        ? `export const useRuntimeConfig = () => ({accessSecret:${JSON.stringify(vectors.keys.access)}});`
        : `import jwt from ${JSON.stringify(pathToFileURL(require.resolve('jsonwebtoken')).href)};
           export default {verify(token, key, options){return jwt.verify(token,key,{...options,clockTimestamp:${vectors.now}});}};`,
      loader: 'js'
    }));
  } }]
});
const { middleware, verifyV2SessionToken } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);

test('unread authentication preserves confirmed revocation when closing Oracle also fails', async t => {
  const token = vectors.cases.find(v => v.type === 'access' && v.expectedValid).token;
  const previous = process.env.NEKO_UNREAD_DRAFT_COMPILED;
  process.env.NEKO_UNREAD_DRAFT_COMPILED = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.NEKO_UNREAD_DRAFT_COMPILED;
    else process.env.NEKO_UNREAD_DRAFT_COMPILED = previous;
  });
  for (const [affected, status, code] of [[0, 401, 40101], [1, 503, 50301]]) {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.url = '/api/v2/sync/unread-summary';
    req.method = 'GET';
    req.headers = { authorization: 'Bearer ' + token };
    const res = new ServerResponse(req);
    const event = createEvent(req, res);
    let closed = 0;
    event.context.getOracleConnection = async () => ({
      execute: async () => ({rowsAffected: affected}),
      close: async () => { closed++; throw Error('driver detail'); }
    });
    try {
      await assert.rejects(middleware(event), e => e.statusCode === status && e.data.code === code);
      assert.equal(closed, 1);
      assert.equal(event.context.auth, undefined);
    } finally { res.destroy(); socket.destroy(); }
  }
});

assert.equal(vectors.cases.length, 35);
for (const vector of vectors.cases) {
  test(`Nuxt token reference: ${vector.id}`, async () => {
    if (vector.type === 'refresh') {
      for (const allowLegacyRefresh of [false,true]) {
        const payload = verifyV2SessionToken(vector.token, vectors.keys.refresh, 'refresh', {allowLegacyRefresh});
        const valid = allowLegacyRefresh ? vector.expectedValidForRotation ?? vector.expectedValid : vector.expectedValid;
        assert.equal(payload !== null,valid);
        if (payload) {
          assert.equal(payload.type,'refresh');
          assert.equal(payload.userId,vector.expectedUserId);
          assert.equal(payload.sessionId,'fixture-session-42');
        }
      }
      return;
    }
    const socket = new Socket();
    const request = new IncomingMessage(socket);
    request.url = '/api/v2/users/me'; request.method = 'GET';
    request.headers = { authorization: `Bearer ${vector.token}` };
    const response = new ServerResponse(request);
    const event = createEvent(request, response);
    let updates = 0;
    event.context.getOracleConnection = async () => ({
      async execute(sql, binds) {
        assert(sql.includes('UPDATE n_auth_sessions'));
        assert.equal(binds.userId, vector.expectedUserId);
        updates++; return { rowsAffected: 1 };
      },
      async close() {}
    });
    try {
      if (vector.expectedValid) {
        await middleware(event);
        assert.equal(event.context.auth.userId, vector.expectedUserId);
        assert.equal(updates, 1);
      } else {
        await assert.rejects(() => middleware(event), error => error.statusCode === 401);
        assert.equal(updates, 0);
      }
    } finally { response.destroy(); socket.destroy(); }
  });
}
