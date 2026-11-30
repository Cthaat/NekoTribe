import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, appendFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { once } from 'node:events';
import { listenForFetch } from '../../../../tests/helpers/loopback-listener.mjs';

const modes = new Set(['success', 'throttle', 'malformed', 'oversized', 'cancel']);
const privatePlan = process.env.B23_LOOPBACK_PLAN;
if (!isAbsolute(privatePlan ?? '')) throw new Error('isolated loopback plan missing');
const plan = JSON.parse(await readFile(privatePlan, 'utf8'));
if (plan.isolated !== true || !isAbsolute(plan.corpus ?? '') || !isAbsolute(plan.rawReceipt ?? '') ||
    !/^[0-9a-f]{64}$/.test(plan.corpusSha256 ?? '') || !Array.isArray(plan.cases)) {
  throw new Error('invalid loopback plan');
}
const corpus = await readFile(plan.corpus);
if (createHash('sha256').update(corpus).digest('hex') !== plan.corpusSha256) throw new Error('fixture corpus mismatch');
const fixtureCases = new Map(JSON.parse(corpus).cases.map(item => [item.id, item]));
const markers = new Set();
for (const row of plan.cases) {
  if (typeof row.marker !== 'string' || !/^B23_[A-Za-z0-9_-]{12,110}$/.test(row.marker) || markers.has(row.marker) ||
      !modes.has(row.mode) || !fixtureCases.has(row.fixtureId)) throw new Error('invalid synthetic marker fixture');
  markers.add(row.marker);
}

const receiver = createServer((req, res) => {
  const task = async () => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let bodyBytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      bodyBytes += chunk.length;
      if (bodyBytes > 131072) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const body = JSON.parse(bytes);
    const matches = plan.cases.filter(row => Array.isArray(body.messages) &&
      body.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes(row.marker)));
    if (matches.length !== 1) { res.writeHead(400).end(); return; }
    const { marker, mode, fixtureId } = matches[0];
    const fixture = fixtureCases.get(fixtureId);
    if (req.url !== fixture.expectedPath) { res.writeHead(404).end(); return; }
    const tag = createHash('sha256').update(marker).digest('hex');
    const emit = (stage, fields = {}) => appendFile(plan.rawReceipt,
      JSON.stringify({ tag, fixtureId, mode, stage, observedAt:new Date().toISOString(), ...fields }) + '\n',
      { encoding:'utf8', mode:0o600 });
    await emit('received', {
      bodyBytes, payloadSha256:createHash('sha256').update(bytes).digest('hex'),
      toolDeclarations:Array.isArray(body.tools) ? body.tools.length : 0,
    });
    if (mode === 'cancel') {
      if (!res.destroyed) await once(res, 'close');
      await emit('peer-closed');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'throttle') res.writeHead(429).end('{"error":"isolated throttle"}');
    else if (mode === 'malformed') res.writeHead(200).end('{"broken":');
    else if (mode === 'oversized') res.writeHead(200).end('x'.repeat(1048577));
    else res.writeHead(fixture.status).end(fixture.responseText ?? JSON.stringify(fixture.response));
    await emit('responded');
  };
  task().catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
});
receiver.requestTimeout = 20000;
const port = Number(plan.port ?? 0);
if (port) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('invalid loopback port');
  receiver.listen(port, '127.0.0.1');
  await once(receiver, 'listening');
} else {
  await listenForFetch(receiver);
}
process.stdout.write(JSON.stringify({ origin:`http://127.0.0.1:${receiver.address().port}` }) + '\n');
process.once('SIGTERM', () => { receiver.closeAllConnections(); receiver.close(); });
