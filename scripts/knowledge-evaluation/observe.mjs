// Preload only into a single, isolated Node server. No request-controlled filenames.
import { channel } from 'node:diagnostics_channel';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const dir = process.env.NEKO_A05_TRACE_DIR;
if (process.env.NEKO_A05_ISOLATED !== '1' || !dir || !isAbsolute(dir)) {
  throw Error('A05 needs an isolated server and a new absolute trace directory');
}
mkdirSync(dir, { mode:0o700 });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

channel('nekotribe.knowledge.single-turn.v1').subscribe(event => {
  try {
    const { conversationId, groupId, viewerId, path, retrievalMs, profile, revision, modelVersion, numbered } = event;
    const file = join(dir, hash(conversationId) + '.json');
    const snapshot = {
      groupId, viewerId, path, retrievalMs,
      configuration:hash([profile, revision, modelVersion, numbered]),
      candidates:event.candidates, evidence:event.evidence
    };
    writeFileSync(file, JSON.stringify(snapshot), { flag:'wx', mode:0o600 });
  } catch {
    // Diagnostics must not turn a successful model call into an HTTP error.
    // The reader requires a snapshot for every successful turn.
    console.error('A05 trace not recorded');
  }
});
