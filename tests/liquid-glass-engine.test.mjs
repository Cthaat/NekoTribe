import assert from 'node:assert/strict';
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
    `,
    resolveDir: repoRoot,
    loader: 'ts',
  },
  bundle: true,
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

  for (const rel of ['app/lib/liquid-glass/engine.ts', 'app/lib/liquid-glass/dom-snapshot.ts']) {
    const src = readText(rel);
    const imports = [...src.matchAll(/^import\s+.*from\s+['"]([^'"]+)['"]/gm)].map(m => m[1]);
    assert.deepEqual(imports, [], `${rel} must remain zero-dependency`);
  }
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

  const segmented = readText('app/components/glass/LiquidGlassSegmented.vue');
  assert.match(segmented, /data-glass-host/);
  assert.match(segmented, /data-glass-highlight/);
  assert.match(segmented, /LiquidGlassLens/);

  const dock = readText('app/components/MobileTabBar.vue');
  assert.match(dock, /data-glass-host/);
  assert.match(dock, /LiquidGlassLayer/);
  assert.match(dock, /LiquidGlassLens/);

  const css = readText('app/assets/css/tailwind.css');
  assert.match(css, /\[data-glass-host\]\[data-glass-ready\]/);
  assert.match(css, /prefers-reduced-transparency: reduce/);
  assert.match(css, /prefers-reduced-motion: reduce/);
});
