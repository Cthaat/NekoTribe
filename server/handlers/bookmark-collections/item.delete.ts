import { v2WriteBookmarkCollectionItem } from '~/server/services/v2/bookmark-collection-items';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event,connection)=>
  v2WriteBookmarkCollectionItem(event,connection,v2SafeRouterId(event,'id'),v2SafeRouterId(event,'collection_id'),false)
));
