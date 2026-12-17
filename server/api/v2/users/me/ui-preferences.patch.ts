import { v2PatchUiPreferences } from '~/server/services/v2/ui-preferences';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2PatchUiPreferences));
