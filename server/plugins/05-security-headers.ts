import { getRequestURL, getResponseHeader, getResponseStatus, setResponseHeader } from 'h3';
import { isChatPath } from '#shared/utils/chat-document';
import { buildCspHeader } from '../utils/csp';

export default defineNitroPlugin(nitroApp => {
  // Keep references so later render hooks (e.g. color-mode) finish before hashing.
  const documents = new WeakMap<object, { head: string[]; bodyAppend: string[] }>();
  nitroApp.hooks.hook('render:html', (html, { event }) => {
    documents.set(event, html);
  });

  nitroApp.hooks.hook('beforeResponse', event => {
    const path = getRequestURL(event).pathname;
    const chatDocument = isChatPath(path) &&
      getResponseStatus(event) === 200 && getResponseHeader(event, 'x-powered-by') === 'Nuxt' &&
      /^text\/html(?:;|$)/i.test(String(getResponseHeader(event, 'content-type')));
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    setResponseHeader(event, 'X-Frame-Options', 'DENY');
    // Keep the GitHub OAuth callback's stricter referrer and CSP policies.
    if (getResponseHeader(event, 'referrer-policy') !== 'no-referrer') {
      setResponseHeader(event, 'Referrer-Policy', 'same-origin');
    }
    const csp = buildCspHeader(process.env, documents.get(event));
    if (csp && !getResponseHeader(event, csp.name)) {
      setResponseHeader(event, csp.name, csp.value);
    }
    // Match middleware/auth.ts, including the explicit public OG cache contract.
    const publicOg = event.method === 'GET' && path === '/api/v2/public/og-meta' &&
      process.env.NUXT_B32_ENABLE !== '0';
    if (!publicOg && /^\/api\/v[12](?:\/|$)/.test(path)) {
      setResponseHeader(event, 'Cache-Control', 'private, no-store');
    }
    setResponseHeader(
      event,
      'Permissions-Policy',
      chatDocument ? 'camera=(self), microphone=(self), geolocation=()' : 'camera=(), microphone=(), geolocation=()'
    );

    if (process.env.COOKIE_SECURE === 'true') {
      setResponseHeader(
        event,
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains'
      );
    }
  });
});
