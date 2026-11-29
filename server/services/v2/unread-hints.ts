import type { Connection } from 'oracledb';

type Audience = 'channel' | 'channelTransition' | 'group' | 'moderation';
type Delivery = {
  user: (id: number) => Promise<void>;
  audience: (db: Connection, scope: Audience, id?: number) => Promise<void>;
};
let delivery: Delivery | undefined;

// Only the explicit draft build installs a publisher. Failed hint delivery
// cannot undo a committed mutation. HTTP remains authoritative.
export function installUnreadDelivery(value: Delivery) { delivery = value; }
export async function hintUser(id: number) {
  if (!delivery) return;
  try { await delivery.user(id); } catch { /* Best effort. */ }
}
export async function hintAudience(db: Connection, scope: Audience, id?: number) {
  if (!delivery) return;
  try { await delivery.audience(db, scope, id); } catch { /* Best effort. */ }
}
