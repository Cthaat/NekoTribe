import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { ref } from 'vue';
import { useFocusRestore } from '../app/composables/useFocusRestore.ts';

const sources = new Map();
const elements = new Map();
const names = [
  'TweetCard', 'TweetCardBody', 'TweetCardActions',
  'AccountHeaderCard', 'AccountHeaderActions', 'AccountHeaderStatsDialog',
  'OverAllPanel', 'OverAllPanelTrends', 'OverAllPanelDetails'
];

function collect(node, result) {
  if (node.tag) result.push(node);
  for (const child of node.children ?? []) collect(child, result);
}

for (const name of names) {
  const file = new URL('../app/components/' + name + '.vue', import.meta.url);
  const source = readFileSync(file, 'utf8');
  const { descriptor, errors } = parse(source, { filename: file.pathname });
  assert.deepEqual(errors, []);
  const nodes = [];
  collect(descriptor.template.ast, nodes);
  elements.set(name, nodes);
  sources.set(name, source);
  compileScript(descriptor, { id: name, inlineTemplate: true });
}

const attr = (node, key) => node.props.find(p =>
  p.name === key || (p.name === 'bind' && p.arg?.content === key));
const handler = (node, name) => node.props.find(p => p.name === 'on' && p.arg?.content === name);
const byTag = tag => [...elements.values()].flat().filter(node => node.tag === tag);

test('all nine card templates compile and every non-native click has a keyboard path', () => {
  let checked = 0;
  for (const [name, nodes] of elements) {
    for (const node of nodes) {
      if (!handler(node, 'click')) continue;
      checked++;
      if (['Button', 'AppButton', 'button'].includes(node.tag)) continue;
      if (node.tag === 'NuxtLink') {
        assert.ok(attr(node, 'to'));
        continue;
      }
      const at = name + ':' + node.loc.start.line;
      assert.ok(attr(node, 'tabindex'), at);
      assert.ok(attr(node, 'aria-label'), at);
      if (node.tag !== 'article') assert.equal(attr(node, 'role')?.value.content, 'button', at);
      for (const key of ['enter', 'space']) {
        assert.ok(node.props.some(p => p.name === 'on' && p.arg?.content === 'keydown' &&
          [key, 'self'].every(k => p.modifiers.some(m => m.content === k))), at + ' ' + key);
      }
    }
  }
  assert.ok(checked >= 25);
  assert.ok(byTag('DropdownMenuItem').every(item => handler(item, 'select')));
});

test('both post layouts and account variants expose toggle state and dialog entry points', () => {
  const actions = elements.get('TweetCardActions').filter(node => node.tag === 'button');
  assert.equal(actions.length, 8);
  assert.ok(actions.every(node => attr(node, 'aria-label')));
  assert.equal(actions.filter(node => attr(node, 'aria-pressed')?.exp.loc.source === 'localIsBookmarked').length, 2);
  assert.equal(byTag('Button').filter(node => attr(node, 'aria-pressed')?.exp.loc.source === 'isFollowing').length, 4);
  assert.equal(byTag('button').filter(node => attr(node, 'aria-expanded')?.exp.loc.source === 'isTextExpanded').length, 1);
  assert.equal(byTag('button').filter(node => attr(node, 'aria-haspopup')?.value.content === 'dialog').length, 6);
  assert.equal(byTag('Dialog').length, 3);
  assert.ok(byTag('Dialog').every(node => attr(node, 'modal')));
  assert.equal(byTag('DialogContent').length, 3);
  assert.ok(byTag('DialogContent').every(node =>
    handler(node, 'escape-key-down') && handler(node, 'close-auto-focus')));
  for (const action of ['bookmark', 'reply', 'like']) {
    assert.ok(elements.get('TweetCardActions').some(node => attr(node, 'data-timeline-action')?.value.content === action));
  }
});

test('charts reference a keyboard-scrollable table with named columns and disable update motion', () => {
  const charts = byTag('ChartContainer').filter(node => attr(node, 'role')?.value.content === 'img');
  assert.equal(charts.length, 4);
  assert.ok(charts.every(node => attr(node, 'aria-labelledby') && attr(node, 'aria-details')?.exp.loc.source === 'tableId'));
  const [table] = byTag('Table');
  assert.equal(attr(table, 'tabindex').value.content, '0');
  assert.equal(attr(table, 'id').exp.loc.source, 'tableId');
  assert.equal(byTag('TableHead').length, 7);
  assert.ok(byTag('TableHead').every(node => attr(node, 'scope')?.value.content === 'col'));
  assert.match(sources.get('OverAllPanel'), /useMediaQuery\('\(prefers-reduced-motion: reduce\)'\)/);
  const containers = [...byTag('VisXYContainer'), ...byTag('VisSingleContainer')];
  assert.equal(containers.length, 5);
  assert.ok(containers.every(node => attr(node, 'duration')?.exp.loc.source === 'reducedMotion ? 0 : undefined'));
});

test('focus rings and reduced motion preserve opaque reading surfaces', () => {
  for (const name of ['TweetCard', 'AccountHeaderCard', 'OverAllPanel']) {
    assert.match(sources.get(name), /@media \(prefers-reduced-motion: reduce\)[\s\S]*transition: none/);
  }
  for (const name of ['TweetCard', 'AccountHeaderCard', 'OverAllPanelDetails']) {
    assert.match(sources.get(name), /:focus-visible/);
  }
  for (const [name, source] of sources) {
    assert.doesNotMatch(source, /liquid-glass-|backdrop-(?:blur|filter)|glass-float/, name);
  }
  assert.doesNotMatch(sources.get('TweetCardBody'), /(?<!motion-safe:)group-hover\/media:scale/);
});

function fixture(t) {
  const doc = { body: {}, activeElement: null };
  class Element {
    ownerDocument = doc;
    isConnected = true;
    disabled = false;
    matches() { return this.disabled; }
    closest() { return null; }
    focus(options) {
      assert.deepEqual(options, { preventScroll: true });
      doc.activeElement = this;
    }
  }
  const original = globalThis.HTMLElement;
  globalThis.HTMLElement = Element;
  t.after(() => {
    if (original === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = original;
  });
  const open = ref(false);
  const trigger = new Element();
  const other = new Element();
  const focus = useFocusRestore(open);
  const close = () => focus.onCloseAutoFocus(new Event('closeAutoFocus', { cancelable: true }));
  return { doc, trigger, other, open, focus, close };
}

test('Escape restores the exact launcher and respects an inner layer or IME', async t => {
  const { doc, trigger, other, open, focus, close } = fixture(t);
  focus.show(trigger);
  focus.show(other);
  const inner = new Event('escapeKeyDown', { cancelable: true });
  inner.preventDefault();
  focus.onEscapeKeyDown(inner);
  assert.equal(open.value, true);
  focus.onEscapeKeyDown(Object.assign(new Event('escapeKeyDown'), { isComposing: true }));
  assert.equal(open.value, true);
  const escape = new Event('escapeKeyDown', { cancelable: true });
  focus.onEscapeKeyDown(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(open.value, false);
  await close();
  assert.equal(doc.activeElement, trigger);
});

test('closing a modal never steals focus after removal, disablement, navigation or rapid reopening', async t => {
  const { doc, trigger, other, open, focus, close } = fixture(t);
  for (const state of ['removed', 'disabled', 'moved', 'reopened']) {
    trigger.isConnected = state !== 'removed';
    trigger.disabled = state === 'disabled';
    doc.activeElement = doc.body;
    focus.show(trigger);
    open.value = false;
    const pending = close();
    if (state === 'moved') doc.activeElement = other;
    if (state === 'reopened') focus.show(other);
    await pending;
    assert.equal(doc.activeElement, state === 'moved' ? other : doc.body);
  }
  open.value = false;
  await close();
  assert.equal(doc.activeElement, other);
});
