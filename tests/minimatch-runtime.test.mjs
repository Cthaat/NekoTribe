import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ESLint } from 'eslint';

// Resolve from the consumers so a vulnerable nested copy cannot hide behind hoisting.
const fromESLint = createRequire(import.meta.resolve('eslint'));
const fromNuxt = createRequire(import.meta.resolve('nuxt'));
const fromServer = createRequire(fromNuxt.resolve('@nuxt/nitro-server/package.json'));
const fromNitro = createRequire(fromServer.resolve('nitropack/package.json'));
const archiverPath = fromNitro.resolve('archiver');
const fromArchiver = createRequire(archiverPath);
const fromReaddir = createRequire(fromArchiver.resolve('readdir-glob'));

test('ESLint and Nitro archive matching use the patched minimatch line', t => {
  for (const [name, resolveFrom] of [['eslint', fromESLint], ['readdir-glob', fromReaddir]]) {
    const { version } = resolveFrom('minimatch/package.json');
    t.diagnostic(`${name} -> minimatch ${version} (${resolveFrom.resolve('minimatch')})`);
    const [major, minor, patch] = version.split('.').map(Number);
    assert.ok(major === 11 && (minor > 0 || patch >= 8), version);
    const { minimatch, escape } = resolveFrom('minimatch');
    const literal = 'notes [v2].md';
    const pattern = escape(literal);
    assert.ok(minimatch(literal, pattern));
    assert.ok(!minimatch('notes v.md', pattern));
  }
});

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'nuxt-glob-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'src', 'nested'), { recursive: true });
  await mkdir(join(cwd, 'src', 'ignored'));
  await writeFile(join(cwd, 'src', '.hidden.js'), 'export default 1;');
  await writeFile(join(cwd, 'src', 'nested', 'app.js'), 'debugger;');
  await writeFile(join(cwd, 'src', 'ignored', 'skip.js'), 'debugger;');
  await writeFile(join(cwd, 'src', 'scratch.tmp'), 'temporary');
  return cwd;
}

test('ESLint selects nested and dot files, honors ignores and refreshes its disk cache', async t => {
  const cwd = await fixture(t);
  const cacheLocation = join(cwd, '.eslintcache');
  const lint = () => new ESLint({
    cwd, cache: true, cacheLocation, cacheStrategy: 'content', overrideConfigFile: true,
    overrideConfig: [
      { ignores: ['**/ignored/**'] },
      { files: ['**/*.js'], rules: { 'no-debugger': 'error' } }
    ]
  }).lintFiles(['src/**/*.js']);

  const results = await lint();
  assert.deepEqual(results.map(item => basename(item.filePath)).sort(), ['.hidden.js', 'app.js']);
  assert.deepEqual(results.flatMap(item => item.messages.map(message => message.ruleId)), ['no-debugger']);
  assert.ok((await stat(cacheLocation)).size > 0);
  await writeFile(join(cwd, 'src', 'nested', 'app.js'), 'export default 2;');
  const updated = await lint();
  assert.equal(updated.length, 2);
  assert.ok(updated.every(item => item.errorCount === 0));
});

test('Nitro ZipArchive glob includes dot files and nested files but skips ignored paths', async t => {
  const cwd = await fixture(t);
  const { ZipArchive } = await import(pathToFileURL(archiverPath));
  const archive = new ZipArchive();
  const entries = [];
  archive.on('entry', entry => entries.push(entry.name));
  const output = buffer(archive);
  archive.glob('**/*', {
    cwd, nodir: true, dot: true, follow: true, ignore: ['**/*.tmp', 'src/ignored/**']
  });
  const [zip] = await Promise.all([output, archive.finalize()]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.deepEqual(entries.sort(), ['src/.hidden.js', 'src/nested/app.js']);
});
