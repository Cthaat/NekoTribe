import { v2ReadPostRevisions } from '~/server/services/v2/post-revision-read';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ReadPostRevisions(event, connection, v2SafeRouterId(event, 'id'))
));
