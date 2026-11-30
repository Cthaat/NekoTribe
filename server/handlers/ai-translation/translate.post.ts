import { defineEventHandler, setResponseHeader } from 'h3';
import { translateText } from '~/server/services/ai/translation';
import { safeV2Action } from '~/server/utils/auth-entry-errors';
import { translationDraftEnabled } from '~/server/utils/translation-draft';
import { v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (!translationDraftEnabled()) v2NotFound();
  return safeV2Action(() => translateText(event));
});
