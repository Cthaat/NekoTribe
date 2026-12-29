import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createEvent } from 'h3';
import { buildCspHeader } from '../server/utils/csp.ts';

const reportOnly = 'Content-Security-Policy-Report-Only';
const enforce = 'Content-Security-Policy';
const defaults = [
  "default-src 'self'", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'",
  "script-src 'self'", "style-src 'self' 'unsafe-inline'", "connect-src 'self' ws: wss:",
  "img-src 'self' data: blob:", "media-src 'self' blob:"
].join('; ');

test('both environments default to reporting and unknown modes cannot disable CSP', () => {
  for (const NODE_ENV of ['production', 'development']) {
    for (const NUXT_CSP_MODE of [undefined, 'report-only', 'typo', 'off\r\n']) {
      assert.deepEqual(buildCspHeader({ NODE_ENV, NUXT_CSP_MODE }), { name: reportOnly, value: defaults });
    }
  }
  assert.deepEqual(buildCspHeader({ NUXT_CSP_MODE: 'enforce' }), { name: enforce, value: defaults });
  assert.equal(buildCspHeader({ NUXT_CSP_MODE: 'off' }), undefined);
});

test('origin lists normalize and deduplicate within their own directives', () => {
  const { value } = buildCspHeader({
    NUXT_CSP_CONNECT_ORIGINS: 'https://API.test:443/, https://api.test, wss://rtc.test:8443, http://localhost:3000',
    NUXT_CSP_MEDIA_ORIGINS: 'https://img.test,ws://bad.test,https://img.test/',
    NUXT_CSP_REPORT_URI: '/reports/csp?site=web'
  });
  assert.equal(value, defaults
    .replace('wss:', 'wss: https://api.test wss://rtc.test:8443 http://localhost:3000')
    .replaceAll('blob:', 'blob: https://img.test') + '; report-uri /reports/csp?site=web');
  assert.equal(buildCspHeader({ NUXT_CSP_REPORT_URI: 'https://collector.test/csp' }).value,
    defaults + '; report-uri https://collector.test/csp');
});

test('reject controls, directive injection, credentials and non-origin sources before URL normalization', () => {
  for (const input of [
    'https://a.test\r\nX-Injection: yes', 'https://a.\ntest', 'https://a.test\t', 'https://a.test\0',
    'https://a.test;script-src *', "https://a.test 'unsafe-eval'", 'https://*.test', '*',
    'https://a..test', 'https://-bad.test', 'https://a.test:70000', 'https://u:p@a.test', 'https://a.test%0D%0A', 'javascript:alert(1)',
    '//evil.test', 'https://a.test\\foo', 'https://a.test#x', 'data:', 'file:///tmp'
  ]) {
    assert.equal(buildCspHeader({
      NUXT_CSP_CONNECT_ORIGINS: input, NUXT_CSP_MEDIA_ORIGINS: input, NUXT_CSP_REPORT_URI: input
    }).value, defaults, JSON.stringify(input));
  }
  for (const uri of ['/a/..//bad.test', '/csp,default-src', '/csp%0A', '/csp\r\n', '/csp;script-src']) {
    assert.equal(buildCspHeader({ NUXT_CSP_REPORT_URI: uri }).value, defaults);
  }
  assert.equal(buildCspHeader({
    NUXT_CSP_CONNECT_ORIGINS: 'https://a.test/path,https://b.test?key=token,https://ok.test'
  }).value, defaults.replace('wss:', 'wss: https://ok.test'));
});

// Load the actual Nitro plugin with an isolated runtime environment and real H3 events.
const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = await build({
  absWorkingDir: root, entryPoints: ['server/plugins/05-security-headers.ts'],
  bundle: true, write: false, format: 'esm', platform: 'node',
  alias: { '#shared': root + 'shared' },
  banner: { js: 'const defineNitroPlugin = plugin => plugin; export const env = {};' },
  define: { 'process.env': 'env' },
  plugins: [{
    name: 'external-h3',
    setup(builder) {
      builder.onResolve({ filter: /^h3$/ }, () => ({ path: import.meta.resolve('h3'), external: true }));
    }
  }]
});
const { default: plugin, env } = await import('data:text/javascript;base64,' +
  Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function headers(path, { config = {}, initial = {}, status = 200, html } = {}) {
  for (const key of Object.keys(env)) delete env[key];
  Object.assign(env, config);
  const hooks = {};
  plugin({ hooks: { hook(name, callback) { hooks[name] = callback; } } });
  const request = new IncomingMessage(new Socket());
  request.url = path;
  request.method = 'GET';
  const response = new ServerResponse(request);
  response.statusCode = status;
  for (const [name, value] of Object.entries(initial)) response.setHeader(name, value);
  const event = createEvent(request, response);
  if (html) hooks['render:html'](html, { event });
  hooks.beforeResponse(event);
  return response.getHeaders();
}

test('the plugin selects exactly one CSP header and keeps baseline headers even when off', () => {
  for (const mode of ['report-only', 'enforce', 'off']) {
    const result = headers('/', { config: { NUXT_CSP_MODE: mode } });
    assert.equal(result[reportOnly.toLowerCase()], mode === 'report-only' ? defaults : undefined);
    assert.equal(result[enforce.toLowerCase()], mode === 'enforce' ? defaults : undefined);
    assert.equal(result['x-content-type-options'], 'nosniff');
    assert.equal(result['referrer-policy'], 'same-origin');
    assert.equal(result['x-frame-options'], 'DENY');
    assert.equal(result['strict-transport-security'], undefined);
    assert.equal(result['cache-control'], undefined);
  }
});

test('only successful Nuxt chat documents get camera and microphone access', () => {
  const initial = { 'content-type': 'text/html; charset=utf-8', 'x-powered-by': 'Nuxt' };
  const result = headers('/zh/chat?conversation=4', { initial, config: { COOKIE_SECURE: 'true' } });
  assert.equal(result['permissions-policy'], 'camera=(self), microphone=(self), geolocation=()');
  assert.equal(result['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  for (const response of [headers('/en/chat'), headers('/en/chat', { initial, status: 404 }), headers('/', { initial })]) {
    assert.equal(response['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
  }
});

test('only bootstrap scripts from Nuxt render chunks receive exact hashes', () => {
  const config = 'window.__NUXT__={};window.__NUXT__.config={public:{}}';
  const theme = '"use strict";(()=>{window["__NUXT_COLOR_MODE__"]={}})()';
  const map = '{"imports":{"#entry":"/_nuxt/index.js"}}';
  const html = {
    head: ['<script type="importmap">' + map + '</script>', '<script>' + theme + '</script>'],
    bodyAppend: ['<script>other()</script><script>' + config + '</script>'],
    body: ['<script>' + config + ';other()</script>']
  };
  const hashes = [map, theme, config].map(code => "'sha256-" + createHash('sha256').update(code).digest('base64') + "'");
  assert.equal(headers('/', { html })[reportOnly.toLowerCase()],
    defaults.replace("script-src 'self'", "script-src 'self' " + hashes.join(' ')));
});

test('private APIs override public cache hints and preserve stricter OAuth and public OG responses', () => {
  const initial = { 'cache-control': 'public, max-age=60' };
  for (const path of ['/api/v2/auth/login', '/api/v2/chat/groups', '/api/v2/media/1/content', '/api/v2/users/me']) {
    assert.equal(headers(path, { initial, status: 401 })['cache-control'], 'private, no-store');
  }
  for (const path of ['/api/v2/public/og-meta', '/storage/a', '/api/v20']) {
    assert.equal(headers(path, { initial })['cache-control'], initial['cache-control']);
  }
  const oauth = headers('/api/v2/auth/oauth/github/callback', {
    config: { NUXT_CSP_MODE: 'enforce' },
    initial: { [enforce]: "default-src 'none'; frame-ancestors 'none'", 'referrer-policy': 'no-referrer' }
  });
  assert.equal(oauth[enforce.toLowerCase()], "default-src 'none'; frame-ancestors 'none'");
  assert.equal(oauth['referrer-policy'], 'no-referrer');
  assert.equal(oauth['cache-control'], 'private, no-store');
});
