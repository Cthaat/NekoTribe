import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = name => readFileSync(new URL('../nginx/' + name, import.meta.url), 'utf8')
  .replace(/#.*$/gm, '').replace(/\s+/g, ' ').trim();
const template = read('gateway.conf.template');
const upstream = /\$\{(API_BACKEND|MEDIA_BACKEND|WS_BACKEND|UI_NUXT)_UPSTREAM\}/g;
const variants = [
  ['gateway.conf.template'],
  ['nginx.conf', 'host_backend', 'host.docker.internal:3000', 128],
  ['nginx.compose.conf', 'app_backend', 'app:3000', 64]
];

// Parse this template's directive subset, keeping server and location scopes distinct.
function parse(config) {
  const root = { lines: [], blocks: new Map() };
  const stack = [root];
  let start = 0;
  for (const { index, 0: token } of config.matchAll(/[{};]/g)) {
    const text = config.slice(start, index).trim();
    const current = stack.at(-1);
    if (token === '{') {
      assert.ok(text && !current.blocks.has(text), 'duplicate or empty block ' + text);
      const block = { lines: [], blocks: new Map() };
      current.blocks.set(text, block);
      stack.push(block);
    } else if (token === '}') {
      assert.equal(text, '', 'missing semicolon before closing brace');
      assert.ok(stack.length > 1, 'unexpected closing brace');
      stack.pop();
    } else {
      assert.ok(text, 'empty directive');
      current.lines.push(text);
    }
    start = index + 1;
  }
  assert.equal(stack.length, 1, 'unclosed block');
  assert.equal(config.slice(start).trim(), '', 'unterminated directive');
  return root;
}

function expectLine(block, key, value) {
  const entries = block.lines.filter(line => line.startsWith(key + ' '));
  assert.deepEqual(entries, [key + ' ' + value]);
}

const headers = {
  Host: '$neko_public_host',
  'X-Real-IP': '$remote_addr',
  'X-Forwarded-For': '$proxy_add_x_forwarded_for',
  'X-Forwarded-Proto': '$scheme',
  'X-Neko-Knowledge-Capabilities': '$http_x_neko_knowledge_capabilities',
  traceparent: '$http_traceparent',
  'X-Request-Id': '$http_x_request_id'
};

for (const [file, backend, host, keepalive] of variants) {
  test(file + ' matches the authoritative routing and security policy', () => {
    const config = read(file);
    if (backend) {
      const prefix = 'upstream ' + backend + ' { server ' + host + '; keepalive ' + keepalive + '; } ';
      assert.equal(config, prefix + template.replace(upstream, 'http://' + backend));
    }
    const root = parse(config.replace(upstream, '$1'));
    const server = root.blocks.get('server');
    expectLine(server, 'client_max_body_size', '64m');
    expectLine(server, 'proxy_http_version', '1.1');
    expectLine(server, 'proxy_pass_header', 'X-Neko-Knowledge-Capabilities');
    expectLine(server, 'access_log', 'off');
    assert.equal(config.match(/\baccess_log\b/g)?.length, 1);
    assert.doesNotMatch(config, /\$(?:request(?:_uri)?|args|query_string)\b|\$arg_/);
    const upgrade = root.blocks.get('map $http_upgrade $neko_connection_upgrade');
    expectLine(upgrade, 'default', 'upgrade');
    expectLine(upgrade, "''", 'close');

    const upload = 'location ~ ^/api/v2/media(/private)?$';
    const content = 'location ~ ^/api/v2/media/[^/]+/content$';
    const routes = {
      'location /api/v2/ai/': 'API_BACKEND',
      [upload]: 'API_BACKEND',
      [content]: 'API_BACKEND',
      'location /api/': 'API_BACKEND',
      'location /storage/': 'MEDIA_BACKEND',
      'location /uploads/': 'API_BACKEND',
      'location /upload/': 'API_BACKEND',
      'location = /_ws': 'WS_BACKEND',
      'location /': 'UI_NUXT'
    };
    assert.deepEqual([...server.blocks.keys()].sort(), Object.keys(routes).sort());
    for (const [route, target] of Object.entries(routes)) {
      const block = server.blocks.get(route);
      expectLine(block, 'proxy_pass', backend ? 'http://' + backend : target);
      const localHeaders = block.lines.some(line => line.startsWith('proxy_set_header '));
      for (const [name, value] of Object.entries(headers)) {
        expectLine(localHeaders ? block : server, 'proxy_set_header ' + name, value);
      }
      if (route === upload) {
        expectLine(block, 'client_max_body_size', '528m');
        expectLine(block, 'proxy_request_buffering', 'off');
        expectLine(block, 'proxy_read_timeout', '360s');
      } else {
        assert.ok(!block.lines.some(line => line.startsWith('client_max_body_size ')), route);
      }
    }
    for (const route of ['location /api/v2/ai/', content]) {
      expectLine(server.blocks.get(route), 'proxy_buffering', 'off');
    }
    const storage = server.blocks.get('location /storage/');
    expectLine(storage, 'proxy_set_header Cookie', '""');
    expectLine(storage, 'proxy_set_header Authorization', '""');
    expectLine(storage.blocks.get('limit_except GET OPTIONS'), 'deny', 'all');
    expectLine(server.blocks.get('location = /_ws'), 'error_log', '/dev/null');
    for (const route of ['location = /_ws', 'location /']) {
      const block = server.blocks.get(route);
      expectLine(block, 'proxy_set_header Upgrade', '$http_upgrade');
      expectLine(block, 'proxy_set_header Connection', '$neko_connection_upgrade');
      expectLine(block, 'proxy_read_timeout', '300s');
      expectLine(block, 'proxy_send_timeout', '300s');
    }
  });
}
