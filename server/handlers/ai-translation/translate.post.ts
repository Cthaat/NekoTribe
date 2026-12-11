import { defineEventHandler, setResponseHeader } from 'h3';
import { translateText } from '~/server/services/ai/translation';
import { sendB23Error } from '~/server/utils/b23-http';
import { translationDraftEnabled, translationDraftPath } from '~/server/utils/translation-draft';
import { v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  try {
    if (!translationDraftEnabled()) v2NotFound();
    return await translateText(event);
  } catch (error) {
    return sendB23Error(event, translationDraftPath, error);
  }
});
