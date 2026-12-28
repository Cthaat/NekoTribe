import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('built Nuxt serves anonymous summaries, rechecks visibility and protects all other pages',
  { timeout: 90000 }, async t => {
    const calls = [];
    const site = 'https://community.example';
    const hidden = new Set();
    const api = createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const type = url.searchParams.get('type');
      const id = url.searchParams.get('id');
      calls.push({ path: url.pathname, type, id, credentials: !!(req.headers.authorization || req.headers.cookie) });
      res.setHeader('Content-Type', 'application/json');
      if (hidden.has(id) || !id) {
        res.writeHead(404).end(JSON.stringify({ code: 40401, data: null }));
      } else if (id === '503') {
        res.writeHead(503).end(JSON.stringify({ code: 50301, message: 'do-not-publish' }));
      } else {
        res.end(JSON.stringify({ code: 200, data: {
          type, id, title: 'Object ' + id, description: 'Summary ' + id + ' <script>notMarkup()</script>',
          image: 'https://private.example/image', url: 'https://private.example/page', internal: 'do-not-publish'
        } }));
      }
    });
    const apiPort = await listen(api);
    t.after(() => { api.closeAllConnections(); api.close(); });
    const reservation = createServer();
    const port = await listen(reservation);
    await new Promise(resolve => reservation.close(resolve));
    const origin = 'http://127.0.0.1:' + port;
    const server = spawn(process.execPath, [fileURLToPath(new URL('../../.output/server/index.mjs', import.meta.url))], {
      env: {
        PATH: process.env.PATH, NODE_ENV: 'production', NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port),
        NUXT_API_SERVER_BASE: 'http://127.0.0.1:' + apiPort, NUXT_PUBLIC_SITE_URL: site
      },
      stdio: ['ignore', 'inherit', 'inherit']
    });
    t.after(async () => {
      if (server.exitCode === null && server.signalCode === null) {
        const stopped = once(server, 'exit');
        server.kill('SIGKILL');
        await stopped;
      }
    });

    const load = path => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    for (let i = 0; ; i++) {
      assert.equal(server.exitCode, null, 'Nuxt exited at startup');
      try {
        const icon = await load('/icon.png');
        assert.equal(icon.status, 200);
        assert.match(icon.headers.get('content-type'), /image\/png/);
        assert.equal(Buffer.from(await icon.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        break;
      } catch (error) {
        if (i >= 120 || error.cause?.code !== 'ECONNREFUSED') throw error;
        await delay(250);
      }
    }

    for (const [path, type, id] of [
      ['/en/tweet/101', 'post', '101'], ['/zh/tweet/102', 'post', '102'],
      ['/zh/user/7/profile', 'user', '7'], ['/en/tags/rust', 'tag', 'rust'],
      ['/en/groups/cats', 'group', 'cats']
    ]) {
      const response = await fetch(origin + path, {
        redirect: 'manual', headers: { cookie: 'browserOnly=synthetic', authorization: 'Bearer synthetic' }
      });
      const html = await response.text();
      assert.equal(response.status, 200, path + ' ' + (response.headers.get('location') ?? ''));
      assert.match(response.headers.get('cache-control'), /no-store/);
      assert.match(html, /data-public-share/);
      assert.ok(html.includes('<title>Object ' + id + '</title>'), path);
      const tags = html.match(/<(?:meta|link)\s[^>]*>/g) || [];
      for (const [name, expected] of [
        ['property="og:title"', 'Object ' + id],
        ['property="og:image"', site + '/icon.png'],
        ['property="og:url"', site + path],
        ['rel="canonical"', site + path]
      ]) {
        const entries = tags.filter(tag => tag.includes(name));
        assert.equal(entries.length, 1, name);
        assert.ok(entries[0].includes('="' + expected + '"'), entries[0]);
      }
      assert.ok(tags.some(tag => tag.includes('property="og:description"') &&
        tag.includes('Summary ' + id + ' &lt;script&gt;notMarkup()&lt;/script&gt;')), path);
      assert.match(html, /\/auth\/login\?share=/);
      assert.ok(!/private\.example|do-not-publish|<script>notMarkup/.test(html), path);
      assert.deepEqual(calls.at(-1), { type, id, path: '/api/v2/public/og-meta', credentials: false });
    }
    hidden.add('101');
    for (const [id, status] of [['101', 404], ['503', 503]]) {
      const response = await load('/en/tweet/' + id);
      assert.equal(response.status, status);
      assert.match(response.headers.get('cache-control'), /no-store/);
      assert.ok(!/Summary 101|Object 101|do-not-publish|rel="canonical"/.test(await response.text()), id);
    }
    assert.match(await (await load('/zh/tweet/102')).text(), /Summary 102/);
    const before = calls.length;
    for (const path of ['/en/user/7/notifications', '/en/groups/cats/posts/101', '/zh/groups/my']) {
      const response = await load(path);
      assert.ok([301, 302, 303, 307, 308].includes(response.status), path);
      assert.match(response.headers.get('location'), /\/auth\/login/);
    }
    assert.equal(calls.length, before);
  });
