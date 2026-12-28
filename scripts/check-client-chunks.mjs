import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = join(process.argv[2] ?? '.', '.output', 'public', '_nuxt');
const files = (await readdir(root, { recursive: true })).filter(path => /\.(?:m?js)$/.test(path));
if (!files.length) throw new Error('No Nuxt client scripts found');

const sizes = [];
for (const file of files) {
  const data = await readFile(join(root, file));
  sizes.push({ file, bytes: data.length, gzip: gzipSync(data).length });
}
sizes.sort((a, b) => b.bytes - a.bytes);
console.table(sizes.slice(0, 8));
const oversized = sizes.filter(chunk => chunk.bytes > 500_000);
if (oversized.length) {
  throw new Error('Client scripts over 500 kB: ' + oversized.map(chunk => chunk.file).join(', '));
}
