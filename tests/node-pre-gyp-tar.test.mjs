import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Follow Nitro's actual dependency chain, even when Yarn nests a second copy.
const fromNuxt = createRequire(import.meta.resolve('nuxt'));
const fromServer = createRequire(fromNuxt.resolve('@nuxt/nitro-server/package.json'));
const fromNitro = createRequire(fromServer.resolve('nitropack/package.json'));
const fromNft = createRequire(fromNitro.resolve('@vercel/nft'));
const fromPreGyp = createRequire(fromNft.resolve('@mapbox/node-pre-gyp'));

test('Nitro resolves a tar 8 compatible node-pre-gyp', t => {
  const preGyp = fromNft('@mapbox/node-pre-gyp/package.json');
  const tar = fromPreGyp('tar/package.json');
  const { satisfies } = fromPreGyp('semver');
  t.diagnostic(`node-pre-gyp ${preGyp.version}, tar ${tar.version}`);
  assert.ok(satisfies(tar.version, '^8.2.2'), tar.version);
  assert.ok(satisfies(tar.version, preGyp.dependencies.tar), preGyp.dependencies.tar);
});

test('node-pre-gyp packages, installs and locates a binding offline', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'nuxt-pre-gyp-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const manifest = join(cwd, 'package.json');
  const binding = join(cwd, 'binding', 'fixture.node');
  const contents = Buffer.from('archive fixture, never loaded as native code');
  await writeFile(manifest, JSON.stringify({
    name: 'nuxt-archive-fixture',
    version: '1.0.0',
    main: 'index.js',
    binary: {
      module_name: 'fixture',
      module_path: 'binding',
      package_name: 'fixture.tar.gz',
      // node-pre-gyp strips file:// and reads its staging path relative to cwd.
      host: 'file://build/stage/'
    }
  }));
  await mkdir(join(cwd, 'binding'));
  await writeFile(binding, contents);

  const cli = fromNft.resolve('@mapbox/node-pre-gyp/bin/node-pre-gyp');
  const options = {
    cwd,
    timeout: 30_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  };
  execFileSync(process.execPath, [cli, 'package'], options);
  await unlink(binding);
  execFileSync(process.execPath, [cli, 'install'], options);
  assert.equal(fromNft('@mapbox/node-pre-gyp').find(manifest), binding);
  assert.deepEqual(await readFile(binding), contents);
});
