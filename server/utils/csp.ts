import { createHash } from 'node:crypto';

type CspEnvironment = Readonly<Record<string, string | undefined>>;
type ScriptChunks = { head: string[]; bodyAppend: string[] };

// Validate before URL parsing: URL silently removes some control characters.
const originPattern = /^(https?|wss?):\/\/[a-z0-9.-]+(?::\d{1,5})?\/?$/i;
const reportPattern = /^(?:https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/|$)|\/(?!\/))[a-z0-9._~/?=&+-]*$/i;

function validHost(url: URL): boolean {
  return url.hostname.length <= 253 && url.hostname.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
  );
}

function origins(value: string | undefined, sockets = false): string[] {
  const result = new Set<string>();
  for (const entry of value?.split(',') ?? []) {
    if (/[^\x20-\x7e]/.test(entry)) continue;
    const source = entry.trim();
    if (!originPattern.test(source) || (!sockets && /^ws/i.test(source))) continue;
    const url = URL.parse(source);
    if (url && validHost(url)) result.add(url.origin);
  }
  return [...result];
}

function reportUri(value: string | undefined): string | undefined {
  if (!value || !reportPattern.test(value)) return;
  const url = URL.parse(value, 'https://localhost');
  if (!url || !validHost(url) || url.pathname.startsWith('//')) return;
  return value.startsWith('/') ? url.pathname + url.search : url.href;
}

// Only Nuxt-generated bootstrap fragments, never the rendered application body.
function bootstrapHashes(html?: ScriptChunks): string[] {
  if (!html) return [];
  const hashes = new Set<string>();
  for (const chunk of [...html.head, ...html.bodyAppend]) {
    for (const [, attrs, code] of chunk.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (!code || attrs?.includes('src=')) continue;
      const config = !attrs && code.startsWith('window.__NUXT__={};window.__NUXT__.config=');
      const imports = attrs?.includes('type="importmap"') && code.includes('"#entry"');
      const theme = !attrs && code.startsWith('"use strict";(()=>{') && code.includes('"__NUXT_COLOR_MODE__"');
      if (config || imports || theme) {
        hashes.add("'sha256-" + createHash('sha256').update(code).digest('base64') + "'");
      }
    }
  }
  return [...hashes];
}

// Development and production both default to report-only, including unknown modes.
export function buildCspHeader(env: CspEnvironment, html?: ScriptChunks) {
  const mode = env.NUXT_CSP_MODE;
  if (mode === 'off') return;
  const media = origins(env.NUXT_CSP_MEDIA_ORIGINS);
  const report = reportUri(env.NUXT_CSP_REPORT_URI);
  const directives = [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    ["script-src 'self'", ...bootstrapHashes(html)].join(' '),
    // Vue bindings and Liquid Glass update inline styles.
    "style-src 'self' 'unsafe-inline'",
    ["connect-src 'self' ws: wss:", ...origins(env.NUXT_CSP_CONNECT_ORIGINS, true)].join(' '),
    ["img-src 'self' data: blob:", ...media].join(' '),
    ["media-src 'self' blob:", ...media].join(' ')
  ];
  if (report) directives.push('report-uri ' + report);
  return {
    name: mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only',
    value: directives.join('; ')
  };
}
