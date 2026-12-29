import { randomUUID } from 'node:crypto';
import { multipartPublicKey } from '../../storage/variant-keys.ts';

export const statusEmojis = ['😊', '☕', '🎧', '💻', '📚', '🌙', '🎮', '💤'] as const;
export const reactionEmojis = ['👍', '❤️', '😂', '😮', '😢', '🎉'] as const;
export const maxReactionsPerPost = 3;
export const maxStatusTtlMs = 86_400_000;

type Reaction = typeof reactionEmojis[number];
export interface ProfileStatus {
  emoji: typeof statusEmojis[number];
  text: string;
  expiresAt: string;
}

interface CoverIdentity {
  mediaId: number;
  storageKey: string;
  objectVersion: string;
}

export interface CoverAsset extends CoverIdentity {
  ownerId: number;
  accessScope: 'public' | 'chat' | 'post';
  status: string;
  mediaType: string;
  mimeType: string;
}

export interface CoverBinding extends CoverIdentity {
  bindingId: string;
}

export interface CoverRelease extends CoverBinding {
  kind: 'release-profile-cover-if-unreferenced';
  ownerId: number;
}

export interface ProfileView {
  viewer_id: number;
  user_id: number;
  cover_url: string | null;
  status: ProfileStatus | null;
}

export interface PostReactions {
  viewer_id: number;
  post_id: number;
  reactions: { emoji: Reaction; count: number; reacted_by_me: boolean }[];
}

interface BlockEdges {
  outgoing: boolean;
  incoming: boolean;
}

// Load both directions for viewer and post author in the same query as the reactions.
export interface ReactionRow {
  userId: number;
  emoji: string;
  active: boolean;
  viewerEdges: BlockEdges;
  authorEdges: BlockEdges;
}

export interface SocialTransaction {
  nowMs: number;
  account(id: number): Promise<{ active: boolean; profileVisibility: 'public' | 'private' } | null>;
  blocks(viewerId: number, targetId: number): Promise<BlockEdges>;
  profile(userId: number): Promise<{ cover: CoverBinding | null; status: ProfileStatus | null }>;
  mediaByKey(storageKey: string): Promise<CoverAsset | null>;
  setCover(userId: number, cover: CoverBinding | null): Promise<void>;
  enqueueRelease(command: CoverRelease): Promise<void>;
  setStatus(userId: number, status: ProfileStatus | null): Promise<void>;
  post(viewerId: number, postId: number): Promise<{
    authorId: number; kind: string; deleted: boolean; canView: boolean;
  } | null>;
  reactionRows(postId: number, viewerId: number, authorId: number): Promise<readonly ReactionRow[]>;
  setReaction(postId: number, userId: number, emoji: Reaction, present: boolean): Promise<void>;
}

export interface SocialRepository {
  // Serialize mutations on the existing owner/post row even when the child table is empty.
  // The callback sees its own writes. Commit on success, roll back on throw, resolve after commit.
  transaction<T>(
    scope: { kind: 'profile' | 'post'; id: number; actorId: number; write: boolean },
    run: (tx: SocialTransaction) => Promise<T>
  ): Promise<T>;
}

export class SocialError extends Error {
  readonly statusCode: number;
  readonly code: number;

  constructor(status: 400 | 401 | 403 | 404 | 409 | 503) {
    super(({ 400: '请求参数错误', 401: '请先登录', 403: '权限不足', 404: '资源不存在',
      409: '请先撤销一项回应', 503: '服务暂不可用' })[status]);
    this.statusCode = status;
    this.code = status * 100 + 1;
  }
}

export function socialEnabled(): boolean {
  return process.env.NEKO_VNEXT2_SOCIAL_ENABLE === '1';
}

function validId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0;
}

function fields(input: unknown, names: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).length !== names.length || !names.every(name => Object.hasOwn(input, name))) {
    throw new SocialError(400);
  }
  return input as Record<string, unknown>;
}

function emojiFrom<T extends string>(value: unknown, allowed: readonly T[]): T {
  const emoji = allowed.find(item => item === value);
  if (!emoji) throw new SocialError(400);
  return emoji;
}

function statusFrom(input: unknown, now: number): ProfileStatus {
  const { emoji, text, expiresAt } = fields(input, ['emoji', 'text', 'expiresAt']);
  if (typeof expiresAt !== 'string' || !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(expiresAt)) {
    throw new SocialError(400);
  }
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end) || end <= now || end - now > maxStatusTtlMs ||
      new Date(end).toISOString() !== expiresAt.replace(/:(\d\d)Z$/, ':$1.000Z')) {
    throw new SocialError(400);
  }
  if (typeof text !== 'string' || text.length > 512 || !text.isWellFormed()) throw new SocialError(400);
  const clean = text.normalize('NFC').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!clean || Array.from(clean).length > 40 || /[<>]|https?:\/\/|bearer\s|private key|(?:cookie|token|password|api[_-]?key)\s*[:=]/iu.test(clean)) {
    throw new SocialError(400);
  }
  return {
    emoji: emojiFrom(emoji, statusEmojis),
    text: clean.replace(/[^\s@]+@[^\s@]+\.[^\s@]+|\d{7,}/gu, '***'),
    expiresAt: new Date(end).toISOString()
  };
}

function visibleStatus(status: ProfileStatus | null, now: number): ProfileStatus | null {
  if (!status) return null;
  try { return statusFrom(status, now); }
  catch (error) {
    if (error instanceof SocialError) return null;
    throw error;
  }
}

const imageKey = /^posts\/images\/([1-9]\d*)\/\d{4}\/(?:0[1-9]|1[0-2])\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpe?g|png|webp|avif)$/;

function managedKey(owner: number, key: string): boolean {
  if (key.length > 500 || /[\r\n]/.test(key)) return false;
  return imageKey.exec(key)?.[1] === String(owner) ||
    (key.startsWith('posts/b13/v1/' + owner + '/') && key.endsWith('/original') && multipartPublicKey(key));
}

async function coverAsset(tx: SocialTransaction, owner: number, key: string): Promise<CoverIdentity | null> {
  if (!managedKey(owner, key)) return null;
  const asset = await tx.mediaByKey(key);
  if (!asset || asset.storageKey !== key || asset.ownerId !== owner || !validId(asset.mediaId) ||
      asset.accessScope !== 'public' || asset.status !== 'ready' || asset.mediaType !== 'image' ||
      !['image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(asset.mimeType) ||
      !asset.objectVersion || (key.startsWith('posts/b13/') && key.split('/')[4] !== String(asset.mediaId))) return null;
  return { mediaId: asset.mediaId, storageKey: key, objectVersion: asset.objectVersion };
}

function sameAsset(a: CoverIdentity | null, b: CoverIdentity | null): boolean {
  return a?.mediaId === b?.mediaId && a?.storageKey === b?.storageKey && a?.objectVersion === b?.objectVersion;
}

function clear(edges: BlockEdges): boolean {
  return edges.outgoing === false && edges.incoming === false;
}

async function requireVisible(tx: SocialTransaction, viewer: number, owner: number): Promise<void> {
  if (viewer === owner) return;
  const user = await tx.account(owner);
  if (!user?.active || user.profileVisibility !== 'public' || !clear(await tx.blocks(viewer, owner))) {
    throw new SocialError(404);
  }
}

async function profileView(tx: SocialTransaction, viewer: number, owner: number): Promise<ProfileView> {
  const { cover, status } = await tx.profile(owner);
  const visible = cover && sameAsset(cover, await coverAsset(tx, owner, cover.storageKey));
  return { viewer_id: viewer, user_id: owner, cover_url: visible ? '/storage/' + cover.storageKey : null,
    status: visibleStatus(status, tx.nowMs) };
}

async function changeCover(tx: SocialTransaction, owner: number, next: CoverIdentity | null): Promise<void> {
  const { cover } = await tx.profile(owner);
  if (sameAsset(cover, next)) return;
  await tx.setCover(owner, next && { ...next, bindingId: randomUUID() });
  if (cover) {
    await tx.enqueueRelease({ ...cover, ownerId: owner, kind: 'release-profile-cover-if-unreferenced' });
  }
}

async function changeStatus(tx: SocialTransaction, owner: number, next: ProfileStatus | null): Promise<void> {
  const { status } = await tx.profile(owner);
  if (status?.emoji === next?.emoji && status?.text === next?.text && status?.expiresAt === next?.expiresAt) return;
  await tx.setStatus(owner, next);
}

function summarize(rows: readonly ReactionRow[], viewer: number, post: number): PostReactions {
  const reactions = reactionEmojis.map(emoji => ({ emoji, count: 0, reacted_by_me: false }));
  for (const row of rows) {
    if (!row.active || !clear(row.viewerEdges) || !clear(row.authorEdges)) continue;
    const entry = reactions.find(item => item.emoji === row.emoji);
    if (!entry) continue;
    entry.count++;
    if (row.userId === viewer) entry.reacted_by_me = true;
  }
  return { viewer_id: viewer, post_id: post, reactions };
}

export function createVNext2Social(repo: SocialRepository) {
  async function run<T>(
    kind: 'post' | 'profile', actorId: number, id: number, write: boolean,
    action: (tx: SocialTransaction) => Promise<T>
  ): Promise<T> {
    if (!socialEnabled()) throw new SocialError(404);
    if (!validId(actorId)) throw new SocialError(401);
    if (!validId(id)) throw new SocialError(400);
    const selfOnly = kind === 'profile' && write;
    try {
      return await repo.transaction({ kind, actorId, id: selfOnly ? actorId : id, write }, async tx => {
        if (!socialEnabled()) throw new SocialError(404);
        if (!Number.isSafeInteger(tx.nowMs)) throw new SocialError(503);
        if (!(await tx.account(actorId))?.active) throw new SocialError(401);
        if (selfOnly && actorId !== id) throw new SocialError(403);
        return action(tx);
      });
    } catch (error) {
      if (error instanceof SocialError) throw error;
      throw new SocialError(503);
    }
  }

  function profile(viewer: number, owner: number, change?: (tx: SocialTransaction) => Promise<void>) {
    return run('profile', viewer, owner, !!change, async tx => {
      await requireVisible(tx, viewer, owner);
      await change?.(tx);
      return profileView(tx, viewer, owner);
    });
  }

  function reactions(viewer: number, id: number, change?: { input: unknown; present: boolean }) {
    return run('post', viewer, id, !!change, async tx => {
      const post = await tx.post(viewer, id);
      if (!post || post.kind !== 'post' || post.deleted !== false || !post.canView || !validId(post.authorId)) {
        throw new SocialError(404);
      }
      await requireVisible(tx, viewer, post.authorId);
      const read = async () => summarize(await tx.reactionRows(id, viewer, post.authorId), viewer, id);
      const current = await read();
      if (!change) return current;
      const emoji = emojiFrom(fields(change.input, ['emoji']).emoji, reactionEmojis);
      const mine = current.reactions.filter(item => item.reacted_by_me);
      if (mine.some(item => item.emoji === emoji) === change.present) return current;
      if (change.present && mine.length >= maxReactionsPerPost) throw new SocialError(409);
      await tx.setReaction(id, viewer, emoji, change.present);
      return read();
    });
  }

  return {
    getProfile: (viewer: number, owner: number) => profile(viewer, owner),
    setCover: (actor: number, owner: number, input: unknown) => profile(actor, owner, async tx => {
      const { cover_url: url } = fields(input, ['cover_url']);
      if (typeof url !== 'string' || !url.startsWith('/storage/')) throw new SocialError(400);
      const key = url.slice('/storage/'.length);
      if (!managedKey(owner, key)) throw new SocialError(400);
      const asset = await coverAsset(tx, owner, key);
      if (!asset) throw new SocialError(404);
      await changeCover(tx, owner, asset);
    }),
    removeCover: (actor: number, owner: number) => profile(actor, owner, tx => changeCover(tx, owner, null)),
    setStatus: (actor: number, owner: number, input: unknown) => profile(actor, owner,
      tx => changeStatus(tx, owner, statusFrom(input, tx.nowMs))),
    removeStatus: (actor: number, owner: number) => profile(actor, owner, tx => changeStatus(tx, owner, null)),
    getReactions: (viewer: number, post: number) => reactions(viewer, post),
    addReaction: (actor: number, post: number, input: unknown) => reactions(actor, post, { input, present: true }),
    removeReaction: (actor: number, post: number, input: unknown) => reactions(actor, post, { input, present: false })
  };
}
