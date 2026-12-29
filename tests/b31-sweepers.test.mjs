import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transform } from 'esbuild';

const source = readFileSync(new URL('../server/plugins/02-oracle.ts', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'ts', format: 'cjs' });
for (const value of [undefined, '1', 'false', '0']) {
  test(`Oracle plugin preserves request and shutdown hooks with NEKO_INPROCESS_SWEEPERS=${value}`, async () => {
    const module = {}, hooks = {}, timers = new Set();
    let worker = false, closed = false;
    const boundary = {
      defineNitroPlugin: fn => fn,
      startCallHistoryWorker() { worker = true; return () => { worker = false; }; },
      searchRequestKey: () => 'request',
      getOracleConnection: async () => 'connection',
      closeOraclePool() { closed = true; }
    };
    runInNewContext(code, {
      module, require: () => boundary, process: { env: { NEKO_INPROCESS_SWEEPERS: value } },
      setInterval(fn) { const timer = { fn, unref() {} }; timers.add(timer); return timer; },
      clearInterval(timer) { timers.delete(timer); }
    });
    module.exports.default({ hooks: { hook(name, fn) { hooks[name] = fn; } } });
    assert.equal(worker, value !== '0');
    assert.equal(timers.size, value === '0' ? 0 : 2);
    const event = { context: {} };
    hooks.request(event);
    assert.equal(await event.context.getOracleConnection(), 'connection');
    await hooks.close();
    assert.ok(closed && !worker && !timers.size);
  });
}
