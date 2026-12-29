import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { build } from 'esbuild';
import { createRenderer, h, proxyRefs, reactive, ref } from 'vue';
import { fileURLToPath } from 'node:url';

const draftPath = new URL('../app/composables/useComposerDraft.ts', import.meta.url);
const draftSource = readFileSync(draftPath, 'utf8');
async function loadComponent(filename) {
  const source = readFileSync(new URL(`../app/components/${filename}`, import.meta.url), 'utf8');
  const { descriptor } = parse(source, { filename });
  const { content } = compileScript(descriptor, { id: 'composer-fixture' });
  const compiled = await build({
    stdin: { contents: content, loader: 'ts' },
    bundle: true, write: false, platform: 'node', format: 'esm',
    plugins: [{ name: 'composer-boundaries', setup(builder) {
      builder.onResolve({ filter: /^(vue|lucide-vue-next)$/ }, args => ({
        path: import.meta.resolve(args.path), external: true
      }));
      builder.onResolve({ filter: /^@\/(utils\/post-(poll-draft|markdown)|composables\/use(ComposerDraft|DragReorder))$/ }, args => ({
        path: fileURLToPath(new URL(`../app/${args.path.slice(2)}.ts`, import.meta.url))
      }));
      builder.onResolve({ filter: /^\.\.\/\.\.\/specifications\/.*\.json$/ }, args => ({
        path: fileURLToPath(new URL(`../${args.path.slice('../../'.length)}`, import.meta.url))
      }));
      builder.onResolve({ filter: /.*/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => {
        const fixture = 'globalThis.__composeMediaFixture';
        const stubs = {
          'vue-sonner': `export const toast = { error: message => ${fixture}.errors.push(message) };`,
          '@/stores/user': `export const usePreferenceStore = () => ${fixture}.preferences;`,
          '@/services/auth-request-queue': `export const authQueueFor = () => ({revision: 0, subscribe: () => () => {}});`,
          '@/utils/private-media': 'export const isPrivateMediaContent = () => false;',
        '@/api/v2/posts': `export const v2UploadMedia = (form, signal) => ${fixture}.upload(form, signal);
            export const v2DeleteMedia = id => ${fixture}.remove(id);`,
          '@/composables/useB13MediaUpload': `export const useB13MediaUpload = () => ({ isEnabled: { value: false }, activeProgress: { value: null }, uploadMediaFile: async () => ({}), resetProgress: () => {} });`,
        };
        const names = Array.from((content + draftSource).matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g))
          .find(match => match[2] === args.path)?.[1]?.split(',').map(name => name.trim()).filter(name => name && !name.startsWith('type ')) ?? [];
        return { contents: stubs[args.path] ?? (
          args.path.endsWith('.vue') ? 'export default {};' : names.map(name => `export const ${name} = {};`).join('\n')
        ) };
      });
    }}]
  });
  return (await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`)).default;
}
const Composer = await loadComponent('TweetComposer.vue');
const Queue = await loadComponent('composer/ComposerMediaQueue.vue');

test('arrow keys move the keyed attachment, preserve focus and respect editing and upload locks', async () => {
  globalThis.useAppLocale = () => ({ t: (_, { number }) => `Attachment ${number}` });
  const mediaDrafts = ref(['a', 'b', 'c'].map((name, id) => ({ id, file: { name }, mediaId: 10 + id })));
  const mediaBusy = ref(false);
  let focused = 0, prevented = 0;
  const card = { isConnected: true, focus: () => focused++ };
  const event = { currentTarget: card, target: card, preventDefault: () => prevented++ };
  try {
    const queue = Queue.setup({ draft: { mediaDrafts, mediaBusy } }, { expose() {} });
    const move = (key, overrides = {}) => queue.moveByKey(
      mediaDrafts.value.findIndex(item => item.id === 0), { ...event, key, ...overrides }
    );
    const first = mediaDrafts.value[0];
    assert.equal(queue.canReorder.value, true);
    await move('ArrowLeft');
    assert.equal(focused, 0);
    await move('ArrowRight');
    assert.equal(queue.mediaLabel(1), 'Attachment 2 / 3 · a');
    await move('ArrowDown');
    assert.deepEqual(mediaDrafts.value.map(item => item.mediaId), [11, 12, 10]);
    assert.equal(mediaDrafts.value[2], first);
    await move('ArrowDown');
    await move('ArrowUp');
    await move('ArrowLeft');
    assert.equal(mediaDrafts.value[0], first);
    assert.equal(focused, 4);
    await move('Enter');
    await move('ArrowRight', { target: {} });
    await move('ArrowRight', { ctrlKey: true });
    queue.mediaReorder.draggingIndex.value = 0;
    await move('ArrowRight');
    queue.mediaReorder.draggingIndex.value = null;
    mediaBusy.value = true;
    await move('ArrowRight');
    assert.equal(queue.canReorder.value, false);
    mediaBusy.value = false;
    mediaDrafts.value = [first];
    await move('ArrowRight');
    assert.equal(queue.canReorder.value, false);
    assert.equal(prevented, 6);
    assert.equal(focused, 4);
  } finally {
    delete globalThis.useAppLocale;
  }
});

test('partial upload retry reuses IDs and only confirmed deletion removes the draft', async () => {
  const uploads = [], removals = [], submitted = [], errors = [];
  const preferences = reactive({ isLoggedIn: true, preferences: { user: { id: 1 }, authSession: { sessionId: 'old' } } });
  let failUpload = true, conflict = true;
  globalThis.useAppLocale = () => ({ t: key => key });
  globalThis.useNuxtApp = () => ({});
  globalThis.__composeMediaFixture = {
    preferences, errors,
    async upload(form) {
      const file = form.get('file');
      uploads.push(file.name);
      if (file.name === 'second.png' && failUpload) throw new Error('upload failed');
      return { media_id: file.name === 'first.png' ? 11 : 12, public_url: `/storage/${file.name}` };
    },
    async remove(id) {
      removals.push(id);
      if (conflict) throw Object.assign(new Error('in use'), { statusCode: 409 });
    }
  };
  let state;
  const renderer = createRenderer({ insert() {}, remove() {}, createComment() { return {}; }, parentNode() { return {}; } });
  const app = renderer.createApp({
    render: () => h({ ...Composer, render: () => null, setup(props, context) {
      const bindings = Composer.setup(props, context);
      state = proxyRefs(bindings.draft);
      return bindings;
    } }, {
      initialDraft: 'Editable AI draft',
      onSubmit: form => submitted.push(form.mediaIds)
    })
  });
  app.mount({});
  try {
    assert.equal(state.tweetContent, 'Editable AI draft');
    state.appendMediaFiles(['first.png', 'second.png'].map(name => new File(['fixture'], name, { type: 'image/png' })));
    await state.handleSubmit();
    assert.deepEqual(uploads, ['first.png', 'second.png']);
    assert.deepEqual(submitted, []);
    state.updateVisibility('private');
    assert.equal(state.visibility, 'public');
    assert.equal(errors.at(-1), 'media.attachmentScopeChanged');
    failUpload = false;
    await state.handleSubmit();
    assert.deepEqual(uploads, ['first.png', 'second.png', 'second.png']);
    assert.deepEqual(submitted, [[11, 12]]);
    await state.removeMedia(state.mediaDrafts[0]);
    assert.deepEqual(state.mediaDrafts.map(item => item.mediaId), [11, 12]);
    assert.equal(errors.at(-1), 'post.composer.mediaInUse');
    conflict = false;
    await state.removeMedia(state.mediaDrafts[0]);
    assert.deepEqual(removals, [11, 11]);
    assert.deepEqual(state.mediaDrafts.map(item => item.mediaId), [12]);
    preferences.preferences.authSession = { sessionId: 'new' };
    assert.deepEqual(state.mediaDrafts, []);
    assert.equal(state.tweetContent, '');
    state.resumeDraft({ draft_id: 12, payload: { group_id: null, content: 'Saved', media_ids: [20] } });
    state.updateVisibility('private');
    assert.equal(state.visibility, 'public');
    assert.deepEqual(state.restoredMediaIds, [20]);
    let finishUpload, request;
    globalThis.__composeMediaFixture.upload = (_, signal) => new Promise(resolve => {
      request = signal;
      finishUpload = resolve;
    });
    state.appendMediaFiles([new File(['fixture'], 'late.png', { type: 'image/png' })]);
    const pending = state.handleSubmit();
    assert.equal(state.mediaBusy, true);
    state.cancelMediaUpload();
    assert.equal(request.aborted, true);
    finishUpload({ media_id: 21, public_url: '/storage/late.png' });
    await pending;
    assert.equal(state.mediaBusy, false);
    assert.equal(state.mediaDrafts[0].mediaId, undefined);
    assert.deepEqual(submitted, [[11, 12]]);
    state.mediaDrafts[0].mediaId = 21;
    await state.removeMedia(state.mediaDrafts[0]);
    assert.deepEqual(removals, [11, 11], 'a saved draft owns its uploads');
  } finally {
    app.unmount();
    delete globalThis.useAppLocale;
    delete globalThis.useNuxtApp;
    delete globalThis.__composeMediaFixture;
  }
});
