import { defineEventHandler, setResponseHeader } from 'h3';
import { digestChannel } from '~/server/services/ai/channel-digest';
import { sendB23Error } from '~/server/utils/b23-http';
import { channelDigestDraftEnabled, channelDigestDraftPath } from '~/server/utils/translation-draft';
import { v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  try {
    if (!channelDigestDraftEnabled()) v2NotFound();
    return await digestChannel(event);
  } catch (error) {
    if (event.node.res.destroyed || event.node.res.writableEnded) return;
    return sendB23Error(event, channelDigestDraftPath, error);
  }
});
