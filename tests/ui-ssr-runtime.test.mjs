import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CalendarDate } from '@internationalized/date';
import { compileScript, parse } from '@vue/compiler-sfc';
import { CalendarRoot } from 'reka-ui';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';

const require = createRequire(import.meta.url);

test('the birthday calendar renders a leap day with the application date library', async () => {
  const fromReka = createRequire(require.resolve('reka-ui'));
  assert.equal(fromReka.resolve('@internationalized/date'), require.resolve('@internationalized/date'));
  const birthday = new CalendarDate(2000, 2, 29);
  const app = createSSRApp({
    render: () => h(CalendarRoot, { locale: 'zh-CN', modelValue: birthday, placeholder: birthday }, {
      default: ({ grid, weekDays, modelValue }) => {
        assert.equal(weekDays.length, 7);
        const selected = grid[0].rows.flat().find(day => day.compare(modelValue) === 0);
        return h('time', selected?.toString());
      }
    })
  });
  assert.ok((await renderToString(app)).includes('<time>2000-02-29</time>'));
});

// Isolate the real head declarations from the pages' network and account setup.
function headDeclarations(file) {
  const source = readFileSync(new URL('../app/' + file, import.meta.url), 'utf8');
  const { descriptor } = parse(source, { filename: file });
  const { scriptSetupAst } = compileScript(descriptor, { id: 'head-' + file });
  const statements = scriptSetupAst.filter(node => node.type === 'ExpressionStatement' &&
    node.expression.type === 'CallExpression' && ['useSeoMeta', 'useHead'].includes(node.expression.callee.name));
  assert.ok(statements.length, file);
  return new Function('useHead', 'useSeoMeta', 'locale', 't', 'description',
    statements.map(node => descriptor.scriptSetup.content.slice(node.start, node.end)).join('\n'));
}

test('Nuxt head resolution preserves login metadata and isolates locale between SSR requests', async () => {
  const fromNuxt = createRequire(require.resolve('nuxt/package.json'));
  const { createHead, renderSSRHead } = await import(pathToFileURL(fromNuxt.resolve('@unhead/vue/server')));
  const { useHead, useSeoMeta } = await import(pathToFileURL(fromNuxt.resolve('@unhead/vue')));
  const declarations = ['app.vue', 'pages/auth/login.vue'].map(headDeclarations);
  for (const lang of ['zh', 'en']) {
    const head = createHead();
    const t = key => lang + '.' + key;
    for (const apply of declarations) {
      apply(input => useHead(input, { head }), input => useSeoMeta(input, { head }),
        { value: lang }, t, t('auth.login.description'));
    }
    const { htmlAttrs, headTags } = await renderSSRHead(head);
    assert.ok(htmlAttrs.includes(`lang="${lang}"`));
    assert.ok(headTags.includes(`<title>${t('auth.login.title')}</title>`));
    assert.match(headTags, /<meta\b(?=[^>]*name="referrer")(?=[^>]*content="no-referrer")/);
    assert.match(headTags, /<meta\b(?=[^>]*property="og:image")(?=[^>]*content="\/icon\.png")/);
    assert.match(headTags, /<link\b(?=[^>]*rel="icon")(?=[^>]*href="\/icon\.png")/);
  }
});
