import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { moderationAdminAccounts } from './moderation';

// The deployment supplies its live moderation allowlist via an atomically
// replaced, coherently shared file. Never reuse an instance's startup copy.
export async function unreadModerators(): Promise<string> {
  const path = process.env.NEKO_UNREAD_MODERATOR_ACCOUNTS_FILE;
  if (!path || !isAbsolute(path)) throw Error('Unread policy unavailable');
  const csv = await readFile(path, 'utf8');
  const accounts = csv.split(',').map(account => account.trim().toLowerCase()).filter(Boolean);
  const local = moderationAdminAccounts();
  if (accounts.some(account => !local.has(account))) throw Error('Unread policy mismatch');
  return JSON.stringify([...new Set(accounts)].sort());
}
