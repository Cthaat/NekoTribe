import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const expectedVersion = require('../package.json').dependencies.sharp;

test('Nuxt Image and the application resolve the same Sharp installation', t => {
  const fromImage = createRequire(require.resolve('@nuxt/image'));
  const fromIpx = createRequire(fromImage.resolve('ipx'));
  const entry = require.resolve('sharp');
  assert.equal(fromIpx.resolve('sharp'), entry);
  t.diagnostic(entry);
});

test('CommonJS and ESM load Sharp and process images with the same libvips', async t => {
  const cjs = require('sharp');
  const { default: esm } = await import('sharp');
  assert.equal(cjs.versions.sharp, expectedVersion);
  assert.equal(esm.versions.sharp, expectedVersion);
  assert.ok(cjs.versions.vips);
  assert.equal(esm.versions.vips, cjs.versions.vips);
  t.diagnostic(`sharp ${cjs.versions.sharp}, libvips ${cjs.versions.vips}`);

  const png = await cjs({
    create: { width: 8, height: 4, channels: 3, background: 'red' }
  }).png().toBuffer();
  const jpeg = await esm(png).resize(4).jpeg().toBuffer();
  const webp = await cjs(jpeg).webp().toBuffer();
  const { format, width, height } = await esm(webp).metadata();
  assert.deepEqual({ format, width, height }, { format: 'webp', width: 4, height: 2 });
});
