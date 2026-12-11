type Audience = 'channel' | 'channelTransition' | 'group' | 'moderation';
type Hint = {scope: 'user', id: number} | {scope: Audience, id?: number};
let publish: ((hint: Hint) => Promise<void>) | undefined;
const pending = new Map<string, Hint>();
let scheduled = false;

export function installUnreadDelivery(deliver: (hint: Hint) => Promise<void>) {
  publish = deliver;
}

async function drain() {
  try {
    for (const [key, hint] of pending) {
      pending.delete(key);
      try { await publish?.(hint); } catch { /* HTTP reconciles missed hints. */ }
    }
  } finally { scheduled = false; }
}

function enqueue(hint: Hint) {
  if (!publish || pending.size >= 256) return;
  pending.set(hint.scope + '/' + (hint.id ?? ''), hint);
  if (!scheduled) {
    scheduled = true;
    setImmediate(() => { void drain(); });
  }
}

// Writers enqueue only identities after commit. The publisher owns its reads.
export function hintUser(id: number) { enqueue({scope: 'user', id}); }
export function hintAudience(scope: Audience, id?: number) { enqueue({scope, id}); }
