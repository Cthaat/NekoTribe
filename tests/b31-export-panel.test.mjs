import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { compileScript, parse } from '@vue/compiler-sfc';
import { transform } from 'esbuild';
import * as vue from 'vue';
import * as client from '../app/utils/b31-client.ts';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const { descriptor } = parse(read('app/components/b31/B31AccountExportsPanel.vue'));
const script = compileScript(descriptor, { id: 'export-panel', inlineTemplate: true });
const { code } = await transform(script.content, { loader: 'ts', format: 'cjs' });

function remove(node) {
  if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
  node.parent = null;
}
const renderer = vue.createRenderer({
  createElement: type => ({ type, children: [], props: {} }),
  createText: text => ({ text }),
  createComment: () => ({}),
  setText(node, text) { node.text = text; },
  setElementText(node, text) { node.text = text; node.children = []; },
  patchProp(node, key, _, value) { node.props[key] = value; },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1],
  insert(node, parent, anchor) {
    remove(node);
    node.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : parent.children.length;
    parent.children.splice(index, 0, node);
  },
  remove
});
const nodes = node => [node, ...(node.children ?? []).flatMap(nodes)];
const text = node => nodes(node).map(n => n.text).join('').trim();

for (const locale of ['zh', 'en']) test(`failed export can be retried and identity change discards late results (${locale})`, async t => {
  const messages = JSON.parse(read(`i18n/locales/${locale}.json`));
  const labels = messages.b31.exports;
  const job = { id: 'q1-old', userId: 7, format: 'zip', status: 'failed', artifactBytes: null,
    createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z',
    failedAt: '2026-01-01T01:02:03Z', errorCode: 'EXPORT_FAILED' };
  let invalidate, finish, retry;
  const auth = { subscribe(listener) { invalidate = listener; return () => { invalidate = null; }; } };
  const imports = {
    vue,
    '@/utils/b31-client': client,
    '@/services/auth-request-queue': { authQueueFor: () => auth },
    '@/api/v2/b31-client': {
      v2B31GetAccountExportStatus: async id => { assert.equal(id, 'latest'); return job; },
      v2B31CreateAccountExport: (format, { signal }) => {
        retry = { format, signal };
        return new Promise(resolve => { finish = resolve; });
      }
    },
    '@/components/glass/LiquidGlassSurface.vue': 'section',
    '@/components/ui/button': { Button: 'button' },
    'lucide-vue-next': { FileArchive: 'i', RefreshCw: 'i', Loader2: 'i' },
    'vue-sonner': { toast: { success: assert.fail, error: assert.fail } }
  };
  const module = {};
  runInNewContext(code, { module, require: name => imports[name], AbortController, useNuxtApp: () => ({}),
    useAppLocale: () => ({ locale: vue.ref(locale), t: key => key.split('.').reduce((m, k) => m[k], messages) }) });
  const app = renderer.createApp(module.exports.default);
  const root = { children: [] };
  app.mount(root);
  t.after(() => app.unmount());
  const button = label => nodes(root).find(n => n.type === 'button' && text(n) === label);
  await button(labels.recover).props.onClick();
  await vue.nextTick();
  assert.ok(text(root).includes(labels.status.failed) && text(root).includes(labels.failure));
  assert.ok(text(root).includes('EXPORT_FAILED'));
  assert.equal(button(labels.download), undefined);
  const again = button(locale === 'zh' ? '重新导出' : 'Export again');
  assert.equal(again.props.disabled, false);
  const pending = again.props.onClick();
  assert.equal(retry.format, 'zip');
  invalidate();
  assert.ok(retry.signal.aborted);
  finish(job);
  await pending;
  await vue.nextTick();
  assert.ok(button(labels.start));
  assert.ok(!text(root).includes(labels.failure) && !text(root).includes('EXPORT_FAILED'));
});
