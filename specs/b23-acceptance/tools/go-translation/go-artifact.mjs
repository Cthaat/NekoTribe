import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [candidate, authority, head, tree] = process.argv.slice(2);
const authorityHead = 'ba6a9d744185644160f4591028cd5d1cf609d497';
const hex = /^[a-f0-9]{40}$/;
if (!candidate || !authority || !hex.test(head ?? '') || !hex.test(tree ?? '')) throw new Error('candidate, authority, head and tree required');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding:'utf8', timeout:5000 }).trim();
if (git(candidate, 'rev-parse','HEAD') !== head || git(candidate, 'rev-parse','HEAD^{tree}') !== tree ||
    git(authority, 'rev-parse','HEAD') !== authorityHead ||
    git(candidate, 'status','--porcelain','--untracked-files=normal') ||
    git(authority, 'status','--porcelain','--untracked-files=normal')) {
  throw new Error('unexpected or dirty fixture checkout');
}

const scratch = mkdtempSync(join(tmpdir(), 'b23-go-translation-'));
const source = join(scratch, 'probe_test.go');
const overlay = join(scratch, 'overlay.json');
const result = join(scratch, 'observed.json');
try {
  const fixtures = resolve(authority, 'specifications/drafts/b23');
  writeFileSync(source, readFileSync(new URL('./go-translation-probe_test.go.txt', import.meta.url)), { flag:'wx' });
  writeFileSync(overlay, JSON.stringify({ Replace:{ [resolve(candidate,'internal/server/b23_public_translation_probe_test.go')]:source } }), { flag:'wx' });
  execFileSync(process.env.B23_GO ?? 'go', [
    '-C', resolve(candidate), 'test', '-overlay', overlay, './internal/server', '-run', '^TestB23PublicTranslationArtifact$', '-count=1',
  ], { timeout:300000, stdio:['ignore','pipe','pipe'], env:{
    ...process.env, B23_GO_FIXTURES:fixtures, B23_GO_PUBLIC_OUTPUT:result,
    B23_GO_CANDIDATE_HEAD:head, B23_GO_CANDIDATE_TREE:tree,
    GOTOOLCHAIN:'local', GOPROXY:'off', GOSUMDB:'off', GOVCS:'*:off', GOWORK:'off', GOFLAGS:'',
  } });
  const observed = JSON.parse(readFileSync(result,'utf8'));
  process.stdout.write(JSON.stringify(observed) + '\n');
} finally {
  for (const file of [source, overlay, result]) rmSync(file, { force:true });
  rmdirSync(scratch);
}
