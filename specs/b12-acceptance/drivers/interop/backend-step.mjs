// Internal to interop.py. All business routes and roles are fixed here.
import { readFileSync } from 'node:fs';
import { Observer, need, Blocked, Failed } from '../backend/backend-io.mjs';
import { runCase } from '../backend/backend-cases.mjs';

const {req, role, step} = JSON.parse(readFileSync(0, 'utf8'));
const log = [];
let result, status = 'PASS', reason;
try {
  const cfg = JSON.parse(readFileSync(process.env.B12_INTEROP_BACKEND_CONFIG, 'utf8'));
  const c = new Observer({...req, group:'http', target:role}, cfg, log);
  need(c.site.backend === role && c.fixture.interopRun === req.run &&
    c.fixture.exclusiveTrial === req.trial, 'dedicated interop fixture missing');
  await c.owner('a');
  switch (step) {
    case 'sample': result = await c.sample(); break;
    case 'scenario':
      need(['snapshot-consistency','partial-commit','moderator-revoked','cache-unavailable','delivery-isolation'].includes(req.case.id),
        'scenario has a different action owner');
      if (req.case.id === 'delivery-isolation') {
        need(role === 'go' && c.endpoint(c.fixture.peerSite).backend === 'rust' &&
          c.endpoint(c.fixture.otherSite).backend === 'nuxt', 'Go/Rust/Nuxt device roles required');
      }
      await runCase(c);
      break;
    default: throw new Blocked('unknown backend observation');
  }
} catch (e) {
  status = e instanceof Failed ? 'FAIL' : 'BLOCKED';
  reason = e instanceof Failed || e instanceof Blocked ? e.message : 'backend observation unavailable';
}
console.log(JSON.stringify({status,reason,result,log}));
process.exitCode = {PASS:0,FAIL:1,BLOCKED:2}[status];
