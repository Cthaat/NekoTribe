import { v2UpdatePost } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const postId = v2SafeRouterId(event, 'id');
  const stageRevision = process.env.NEKO_POST_REVISIONS_COMPILED === '1' &&
    process.env.NEKO_POST_REVISION_WRITES === '1'
    ? (await import('~/server/services/v2/post-revision-write')).stagePostRevision
    : undefined;
  return await v2UpdatePost(event, connection, postId, stageRevision);
}));
