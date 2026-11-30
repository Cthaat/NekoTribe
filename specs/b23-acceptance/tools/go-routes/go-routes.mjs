import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [candidate, authority, head, tree, mode] = process.argv.slice(2);
const authorityHead = 'ba6a9d744185644160f4591028cd5d1cf609d497';
const isGitID = value => /^[a-f0-9]{40}$/.test(value ?? '');
if (!candidate || !authority || !isGitID(head) || !isGitID(tree) || !['off','on'].includes(mode)) {
  throw new Error('usage: go-routes.mjs <candidate> <authority> <head> <tree> <off|on>');
}
const git = (dir, ...args) => execFileSync('git', ['-C',dir,...args], { encoding:'utf8', timeout:5000 }).trim();
if (git(candidate,'rev-parse','HEAD') !== head || git(candidate,'rev-parse','HEAD^{tree}') !== tree ||
    git(authority,'rev-parse','HEAD') !== authorityHead || git(candidate,'status','--porcelain') || git(authority,'status','--porcelain')) {
  throw new Error('checkout pin mismatch');
}
const scratch = mkdtempSync(join(tmpdir(),'b23-go-route-'));
const source = join(scratch,'probe_test.go');
const overlay = join(scratch,'overlay.json');
const result = join(scratch,'observed.json');
try {
  writeFileSync(source,readFileSync(new URL('./go-route-probe_test.go.txt',import.meta.url)),{flag:'wx'});
  writeFileSync(overlay,JSON.stringify({ Replace:{ [resolve(candidate,'internal/server/b23_public_route_probe_test.go')]:source } }),{flag:'wx'});
  execFileSync(process.env.B23_GO ?? 'go', [
    '-C',resolve(candidate),'test','-overlay',overlay,'./internal/server','-run','^TestB23NativeRouteObservation$','-count=1',
  ],{ timeout:300000, stdio:['ignore','pipe','pipe'], env:{
    ...process.env, B23_GO_ROUTE_CANDIDATE:resolve(candidate),
    B23_GO_ROUTE_DRAFT:resolve(authority,'specifications/drafts/b23/openapi.json'),
    B23_GO_ROUTE_OUTPUT:result, B23_GO_ROUTE_MODE:mode,
    GOTOOLCHAIN:'local', GOPROXY:'off', GOSUMDB:'off', GOVCS:'*:off', GOWORK:'off', GOFLAGS:'',
  } });
  const routes = JSON.parse(readFileSync(result,'utf8'));
  if (!Array.isArray(routes) || routes.length !== (mode === 'on' ? 8 : 0)) throw new Error('unexpected native route observations');
  for (const route of routes) {
    if (!/^[A-Z]+$/.test(route.method) || typeof route.path !== 'string' ||
        !/^internal\/server\/[a-z0-9_]+\.go$/.test(route.handler)) throw new Error('invalid observed handler');
    route.blob = git(candidate,'rev-parse','--verify',head+':'+route.handler);
    if (!isGitID(route.blob) || route.blob !== git(candidate,'hash-object',route.handler)) {
      throw new Error('observed handler differs from candidate Git source');
    }
  }
  process.stdout.write(JSON.stringify({head,tree,mode,routes})+'\n');
} finally {
  for (const file of [source,overlay,result]) rmSync(file,{force:true});
  rmdirSync(scratch);
}
