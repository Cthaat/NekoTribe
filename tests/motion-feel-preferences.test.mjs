import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from '@vue/compiler-sfc';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import * as pinia from 'pinia';
import * as vue from 'vue';

globalThis.__testMotionPinia = pinia;
globalThis.__testMotionVue = vue;
const root = fileURLToPath(new URL('../', import.meta.url));

const built = await build({
  stdin: {
    contents: [
      "export { usePreferenceStore } from './app/stores/user';",
      "export { createSpring, normalizeMotionFeel, MOTION_FEEL_PRESETS } from './app/lib/motion/spring';"
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  alias: { '@': `${root}app` },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'motion-pref-boundaries',
      setup(b) {
        for (const name of ['pinia', 'vue', '@/services', '@/utils/assets', '#app']) {
          b.onResolve(
            { filter: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) },
            () => ({ path: name, namespace: 'stub' })
          );
        }
        b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({
          loader: 'js',
          contents:
            path === 'pinia'
              ? 'export const defineStore = globalThis.__testMotionPinia.defineStore;'
              : path === 'vue'
                ? 'export const computed = globalThis.__testMotionVue.computed;'
                : path === '#app'
                  ? 'export const useNuxtApp = () => globalThis.__motionOwner;'
                  : path === '@/services'
                    ? 'export const v2RefreshCurrentToken = () => Promise.resolve({}); export const v2LogoutCurrent = () => Promise.resolve();'
                    : 'export const normalizeAvatarUrl = x => x;'
        }));
      }
    }
  ]
});

const mod = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

async function fixture(run) {
  const instance = pinia.createPinia();
  pinia.setActivePinia(instance);
  globalThis.ref = vue.ref;
  globalThis.useNuxtApp = () => globalThis.__motionOwner;
  globalThis.useCookie = (_name, options) => vue.ref(options.default());
  globalThis.__motionOwner = { runWithContext: (action) => action() };
  const store = mod.usePreferenceStore();
  try {
    await run({ store });
  } finally {
    const active = pinia.getActivePinia();
    if (active && active !== instance) pinia.disposePinia(active);
    pinia.disposePinia(instance);
    for (const key of ['ref', 'useCookie', 'useNuxtApp', '__motionOwner']) {
      delete globalThis[key];
    }
  }
}

test('motion_feel defaults to silky, updates across presets, and normalizes invalid inputs', () =>
  fixture(async ({ store }) => {
    assert.equal(store.preferences.motion_feel, 'silky');

    store.updatePreference('motion_feel', 'crisp');
    assert.equal(store.preferences.motion_feel, 'crisp');

    store.updatePreference('motion_feel', 'springy');
    assert.equal(store.preferences.motion_feel, 'springy');

    assert.equal(mod.normalizeMotionFeel('unknown'), 'silky');
    assert.equal(mod.normalizeMotionFeel('crisp'), 'crisp');
    assert.equal(mod.normalizeMotionFeel('springy'), 'springy');
    assert.ok(mod.MOTION_FEEL_PRESETS.crisp.stiffness > mod.MOTION_FEEL_PRESETS.silky.stiffness);
    assert.ok(mod.MOTION_FEEL_PRESETS.silky.damping > mod.MOTION_FEEL_PRESETS.springy.damping);
  }));

test('createSpring safely snaps in SSR/non-RAF environments without throwing', () => {
  const seen = [];
  const sp = mod.createSpring(0, (v) => seen.push(v));
  sp.to(10);
  assert.equal(sp.value, 10);
  assert.equal(sp.target, 10);
  assert.deepEqual(seen, [10]);
  sp.snap(4);
  assert.equal(sp.value, 4);
  sp.stop();
});

test('zh and en locales stay structurally aligned for proPricing and motionFeel keys', () => {
  const zh = JSON.parse(readFileSync(new URL('../i18n/locales/zh.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../i18n/locales/en.json', import.meta.url), 'utf8'));

  for (const key of [
    'motionFeel',
    'motionFeelDesc',
    'motionFeelCrisp',
    'motionFeelSilky',
    'motionFeelSpringy',
    'motionFeelTryHint'
  ]) {
    assert.equal(typeof zh.account.appearance[key], 'string');
    assert.equal(typeof en.account.appearance[key], 'string');
  }

  assert.equal(zh.account.proPricing.faq.items.length, 5);
  assert.equal(en.account.proPricing.faq.items.length, 5);
  assert.equal(zh.account.proPricing.personal.free.features.length, 5);
  assert.equal(en.account.proPricing.personal.free.features.length, 5);
  assert.equal(zh.account.proPricing.personal.byok.features.length, 5);
  assert.equal(en.account.proPricing.personal.byok.features.length, 5);
  assert.equal(zh.account.proPricing.personal.pro.features.length, 5);
  assert.equal(en.account.proPricing.personal.pro.features.length, 5);
});

test('pro pricing and spring SFCs compile cleanly and satisfy Anti AI-Slop invariants', () => {
  const files = [
    '../app/pages/account/pro.vue',
    '../app/pages/account/billing.vue',
    '../app/pages/account/appearance.vue',
    '../app/components/pro/ProLiveUsageLedger.vue',
    '../app/components/pro/ProComparisonTable.vue',
    '../app/components/motion/SpringSegmentedControl.vue',
    '../app/components/motion/SpringNumberRoll.vue',
    '../app/components/motion/SpringStatefulButton.vue',
    '../app/components/motion/SpringAccordionItem.vue'
  ];

  const forbidden = /\b(bg-gradient-|from-purple|from-violet|from-indigo|backdrop-blur|rounded-3xl|scale-105)\b/;
  for (const rel of files) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const parsed = parse(src);
    assert.equal(parsed.errors.length, 0, `${rel} had SFC parse errors`);
    if (!rel.endsWith('appearance.vue')) {
      assert.equal(forbidden.test(src), false, `${rel} violated Anti AI-Slop class rules`);
    }
  }
});
