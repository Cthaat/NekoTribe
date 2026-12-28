interface DiscussionPost {
  id: number;
  visibility: string;
  content: string;
}

interface DiscussionComment {
  postId: number;
  content: string;
}

function discussionParts<T extends DiscussionComment>(post: DiscussionPost, comments: readonly T[]) {
  const content = post.content.trim();
  if (post.visibility !== 'public' || !content) return null;
  const encoder = new TextEncoder();
  let bytes = encoder.encode(content).length;
  if (bytes > 16384) return null;
  const parts = [content];
  const included: T[] = [];
  for (const comment of comments) {
    if (parts.length > 20) break;
    const text = comment.content.trim();
    if (comment.postId !== post.id || !text) continue;
    const size = 2 + encoder.encode(text).length;
    if (bytes + size > 16384) break;
    parts.push(text);
    included.push(comment);
    bytes += size;
  }
  return { text:parts.join('\n\n'), included };
}

export function discussionDraft(post: DiscussionPost, comments: readonly DiscussionComment[]): string {
  return discussionParts(post, comments)?.text ?? '';
}

export interface DiscussionReview {
  readonly anchor: {
    readonly sourceType: 'post' | 'group_post';
    readonly postId: number;
    readonly groupId?: number;
    readonly visibility: 'public';
    readonly snapshotDigest: string;
  };
  text: string;
  verify: (signal: AbortSignal) => Promise<boolean>;
}

// Keep only the sources actually shown to the writer. New comments cannot
// silently replace a removed comment, even if the two texts are identical.
export async function prepareDiscussion(
  postId: number,
  seen: ReadonlySet<number>,
  comments: () => Promise<readonly (DiscussionComment & { id: number })[]>,
  post: () => Promise<DiscussionPost>,
  current: () => boolean,
  groupId?: number
): Promise<DiscussionReview | null> {
  const ids = new Set(seen);
  const confirmed = ids.size ? (await comments()).filter(row =>
    row.postId === postId && ids.delete(row.id)) : [];
  if (!current()) return null;
  const fresh = await post();
  if (!current()) return null;
  const draft = fresh.id === postId && discussionParts(fresh, confirmed);
  if (!draft) throw Error('DISCUSSION_SUMMARY_UNAVAILABLE');
  const original = fresh.content;
  const sources = draft.included.map(({id,content}) => ({id,content}));
  const snapshot = JSON.stringify([groupId ?? null, postId, original, sources.map(row => [row.id,row.content])]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
  if (!current()) return null;
  const snapshotDigest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2,'0')).join('');
  return {
    anchor: { sourceType: groupId === undefined ? 'post' : 'group_post', postId,
      ...(groupId === undefined ? {} : {groupId}), visibility:'public', snapshotDigest },
    text:draft.text,
    async verify(signal) {
      signal.throwIfAborted();
      if (sources.length) {
        const visible = await comments();
        signal.throwIfAborted();
        for (const source of sources) {
          const matches = visible.filter(row => row.postId === postId && row.id === source.id);
          if (matches.length !== 1 || matches[0]?.content !== source.content) return false;
        }
      }
      const item = await post();
      signal.throwIfAborted();
      return item.id === postId && item.visibility === 'public' && item.content === original;
    }
  };
}

type Identity = { subscribe: (fn: () => void) => () => void };
const pending = new WeakMap<object, { revision: number; review: DiscussionReview; clear: () => void }>();

export function stageDiscussionDraft(app: object, revision: number, review: DiscussionReview, auth?: Identity): () => void {
  pending.get(app)?.clear();
  let unsubscribe: (() => void) | undefined;
  function clear() {
    if (pending.get(app)?.clear === clear) pending.delete(app);
    unsubscribe?.();
    unsubscribe = undefined;
  }
  pending.set(app,{revision,review,clear});
  unsubscribe = auth?.subscribe(clear);
  return clear;
}

export function takeDiscussionDraft(app: object, revision: number): DiscussionReview | undefined {
  const draft = pending.get(app);
  draft?.clear();
  return draft?.revision === revision ? draft.review : undefined;
}
