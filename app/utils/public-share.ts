export type ShareKind = 'post' | 'tag' | 'group' | 'user';

export interface ShareTarget {
  type: ShareKind;
  id: string;
  path: string;
}

export interface ShareSummary {
  title: string;
  description: string;
}

const reservedGroups = new Set(['discover', 'invites', 'my', 'posts', 'invite']);

// This allowlist is used both before login and after a successful login.
// A group post is a separate resource and must never be looked up by post ID.
export function publicShareTarget(path: unknown): ShareTarget | null {
  if (typeof path !== 'string' || path.length > 1700 || /[?#\\\s\u0000-\u001f\u007f]/.test(path)) return null;
  const route = path.replace(/^\/(?:en|zh)(?=\/)/, '').replace(/\/$/, '');
  const post = /^\/tweet\/([1-9]\d{0,18})$/.exec(route);
  if (post?.[1]) return { type: 'post', id: post[1], path: route };
  const user = /^\/user\/([1-9]\d{0,18})\/profile$/.exec(route);
  if (user?.[1]) return { type: 'user', id: user[1], path: route };

  const match = /^\/(groups|tags)\/([^/]+)$/.exec(route);
  if (!match?.[2]) return null;
  try {
    const id = decodeURIComponent(match[2]);
    if (id.length > 128 || /[\s\u0000-\u001f\u007f/\\?#%]/.test(id) || id === '.' || id === '..') return null;
    const group = match[1] === 'groups';
    if (group && reservedGroups.has(id.toLowerCase())) return null;
    return { type: group ? 'group' : 'tag', id, path: '/' + match[1] + '/' + encodeURIComponent(id) };
  } catch {
    return null;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readShareSummary(value: unknown, target: ShareTarget): ShareSummary | null {
  if (!object(value) || value.code !== 200 || !object(value.data)) return null;
  const { type, id, title, description } = value.data;
  if (type !== target.type || typeof id !== 'string' || !id) return null;
  // B3.2 returns the stored tag casing and canonical slug for group IDs.
  const numericGroup = type === 'group' && /^[1-9]\d*$/.test(target.id);
  if (type === 'tag' ? id.toLowerCase() !== target.id.toLowerCase() : !numericGroup && id !== target.id) return null;
  if (typeof title !== 'string' || !title.trim() || typeof description !== 'string') return null;
  // Do not serialize API URLs, private media, or any extra response fields into HTML.
  return { title: title.trim(), description: description.trim() };
}

export function shareOrigin(configured: unknown, requestOrigin: string): string {
  const value = typeof configured === 'string' && configured.trim() ? configured.trim() : requestOrigin;
  const parsed = new URL(value);
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Expected an HTTP(S) site origin');
  }
  return parsed.origin;
}
