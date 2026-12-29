import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function readText(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

const built = await build({
  stdin: {
    contents: `
      export * from './app/lib/liquid-glass/engine.ts';
      export * from './app/lib/liquid-glass/dom-snapshot.ts';
      export * from './app/lib/liquid-glass/constants.ts';
      export * as shaders from './app/lib/liquid-glass/shaders.ts';
      export * as tier from './app/lib/liquid-glass/performance-tier.ts';
      export * as geometry from './app/lib/liquid-glass/geometry.ts';
      export * as springs from './app/lib/liquid-glass/springs.ts';
    `,
    resolveDir: repoRoot,
    loader: 'ts',
  },
  bundle: true,
  metafile: true,
  write: false,
  platform: 'neutral',
  format: 'esm',
});

const glass = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('verbatim WebGL2 engine and dom-snapshot expose required symbols with zero external dependencies', () => {
  assert.equal(typeof glass.getGlassEngine, 'function');
  assert.equal(typeof glass.stepSpring, 'function');
  assert.equal(typeof glass.rubberBand, 'function');
  assert.equal(typeof glass.lerp, 'function');
  assert.equal(typeof glass.clamp, 'function');
  assert.equal(typeof glass.mixRgb, 'function');
  assert.equal(typeof glass.drawDom, 'function');
  assert.equal(typeof glass.drawAround, 'function');
  assert.ok(glass.SPRINGS.press && glass.SPRINGS.slide && glass.SPRINGS.drag);
  assert.ok(glass.PULL && glass.GLOW && glass.LIGHT);

  // SSR guard: getGlassEngine returns null cleanly when window/document do not exist.
  assert.equal(glass.getGlassEngine(), null);

  for (const rel of Object.keys(built.metafile.inputs)) {
    if (rel !== '<stdin>') assert.match(rel, /^app\/lib\/liquid-glass\/[\w-]+\.ts$/);
  }
  for (const output of Object.values(built.metafile.outputs)) assert.deepEqual(output.imports, []);
});

test('v3.2 shader strings remain byte-identical to 33438fe6 and use four slots', () => {
  const { VERTEX, FRAGMENT, NEAR_NAMES, NEAR_PAIR, NEAR_VALUES, DROP_NAMES } = glass.shaders;
  const digest = source => createHash('sha256').update(source).digest('hex');
  assert.equal(digest(VERTEX), '655c244ab7ccf501775f354df686e623d04b0ac274b3386472de7c127afe5227');
  assert.equal(digest(FRAGMENT), '481c4051eecc623b95cc6b5d89a220efed27587559e43257b416b92d4ab5c44a');
  assert.equal(NEAR_NAMES.length, 4);
  assert.equal(NEAR_VALUES, 38);
  for (let i = 0; i < 4; i++) {
    assert.equal(DROP_NAMES[i], `uDrops[${i}]`);
    assert.equal(NEAR_PAIR[i], `uNearPair[${i}]`);
    assert.equal(NEAR_NAMES[i].length, 9);
  }
});

test('critical and underdamped spring steps preserve timing and exact settling', () => {
  assert.equal(glass.stepSpring, glass.springs.stepSpring);
  assert.deepEqual(glass.SPRINGS.press, { omega: 16, zeta: 0.6 });
  const state = { x: 0, v: 0 };
  assert.equal(glass.stepSpring(state, 1, { omega: 10, zeta: 1 }, 0.1), true);
  assert.ok(Math.abs(state.x - (1 - 2 / Math.E)) < 1e-12);
  assert.ok(Math.abs(state.v - 10 / Math.E) < 1e-12);
  const press = { x: 0, v: 0 };
  glass.stepSpring(press, 1, glass.SPRINGS.press, Math.PI / 12.8);
  assert.ok(press.x > 1);
  assert.equal(glass.stepSpring(press, 1, glass.SPRINGS.press, 5), false);
  assert.deepEqual(press, { x: 1, v: 0 });
  assert.equal(glass.rubberBand(-5, 20), -glass.rubberBand(5, 20));
});

test('live reduced motion, pixel ratio and frost fallbacks preserve the original thresholds', () => {
  const { reducedMotionQuery, deviceScale, backSkipOf, frostTexel } = glass.tier;
  const query = { matches: false };
  globalThis.window = { matchMedia(value) {
    assert.equal(value, '(prefers-reduced-motion: reduce)');
    return query;
  } };
  try {
    const reduced = reducedMotionQuery();
    assert.equal(reduced.matches, false);
    query.matches = true;
    assert.equal(reduced.matches, true);
  } finally {
    delete globalThis.window;
  }
  assert.deepEqual([0, 1, 1.5, 2, 3].map(deviceScale), [1, 1, 1.5, 2, 2]);
  const lens = { hx: 250, hy: 150, refraction: { blur: 20 } };
  assert.equal(backSkipOf(lens, 2), 2);
  assert.equal(backSkipOf({ ...lens, blob: { material: {} } }, 2), 0);
  assert.equal(backSkipOf({ refraction: { blur: 20, blurMix: 0.99 } }, 2), 0);
  assert.equal(frostTexel(lens, 1, 4.99), 0);
  assert.equal(frostTexel({ ...lens, hx: 249 }, 1, 5), 0);
  assert.equal(frostTexel(lens, 1, 5), 2);
  assert.equal(frostTexel(lens, 2, 20), 3);
});

test('only bounded, isolated glass can use a partial canvas', () => {
  const { shownOf, holds } = glass.geometry;
  const lens = { unit: 1, cx: 50, cy: 50, hx: 10, hy: 5, bodyX: 0, shadow: 0 };
  const box = shownOf(lens, 1, 100, 100, 0, false);
  assert.deepEqual(box, { x: 37, y: 42, w: 26, h: 16 });
  assert.equal(shownOf(lens, 1, 100, 100, 1, false), null);
  assert.equal(shownOf(lens, 1, 100, 100, 0, true), null);
  assert.equal(holds(box, null), false);
  assert.equal(holds(null, box), true);
});

test('stepSpring converges monotonically to target and rubberBand stays bounded', () => {
  const spring = { x: 0, v: 0 };
  for (let i = 0; i < 180; i++) {
    glass.stepSpring(spring, 1, glass.SPRINGS.press, 1 / 60);
  }
  assert.ok(Math.abs(spring.x - 1) < 0.01, `expected spring near 1, got ${spring.x}`);
  assert.ok(Math.abs(spring.v) < 0.05, `expected spring velocity near 0, got ${spring.v}`);

  const limit = 30;
  const small = glass.rubberBand(10, limit);
  const big = glass.rubberBand(1000, limit);
  assert.ok(small > 0 && small < 10);
  assert.ok(big > small && big < limit, `expected rubberBand monotonic below limit ${limit}, got ${big}`);
});

test('Liquid Glass v3.2 Vue components and optical constants match contract', () => {
  assert.equal(glass.CARD_OPTICS.bendMode, 'radial');
  assert.equal(glass.CARD_OPTICS.saturation, 1.5);
  assert.ok(glass.CARD_SHADOW.includes('rgba(0, 0, 0, 0.08)'));
  assert.match(glass.GLASS_CSS, /\[data-glass-host\]\[data-glass-ready\]/);
  for (const preset of ['dock', 'island', 'popover', 'button', 'pill']) {
    assert.ok(glass.SURFACE_OPTICS[preset], `Missing SURFACE_OPTICS.${preset}`);
  }

  const requiredFiles = [
    'app/components/glass/LiquidGlassFilterDefs.vue',
    'app/components/glass/LiquidGlassLayer.vue',
    'app/components/glass/LiquidGlassLens.vue',
    'app/components/glass/LiquidGlassButton.vue',
    'app/components/glass/LiquidGlassCard.vue',
    'app/components/glass/LiquidGlassBadge.vue',
    'app/components/glass/LiquidGlassSlideToConfirm.vue',
    'app/components/glass/LiquidGlassSurface.vue',
    'app/components/glass/LiquidGlassSegmented.vue',
    'app/components/glass/LiquidGlassIconButton.vue',
  ];
  for (const rel of requiredFiles) {
    assert.equal(fs.existsSync(path.join(repoRoot, rel)), true, `Missing ${rel}`);
    const content = readText(rel);
    if (!rel.endsWith('Surface.vue') && !rel.endsWith('Card.vue') && !rel.endsWith('Button.vue') && !rel.endsWith('IconButton.vue') && !rel.endsWith('Segmented.vue')) {
      assert.match(content, /onMounted/, `${rel} must mount DOM/WebGL hooks inside onMounted for SSR safety`);
    }
  }

  const surface = readText('app/components/glass/LiquidGlassSurface.vue');
  assert.doesNotMatch(surface, /data-glass-host/);
  assert.doesNotMatch(surface, /LiquidGlassLayer/);

  const dock = readText('app/components/MobileTabBar.vue');
  assert.doesNotMatch(dock, /data-glass-host|LiquidGlassLayer|LiquidGlassLens/);

  const css = readText('app/assets/css/tailwind.css');
  assert.match(css, /--background:\s*oklch\(1 0 0\)/);
  assert.match(css, /--border:\s*oklch/);
  assert.match(css, /prefers-reduced-motion: reduce/);
});
