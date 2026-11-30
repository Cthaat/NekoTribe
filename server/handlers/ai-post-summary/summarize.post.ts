import { defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { summarizePost } from '~/server/services/ai/post-summary';
import { b23Failure, sendB23Error } from '~/server/utils/b23-http';
import { postSummaryDraftEnabled, postSummaryDraftPath } from '~/server/utils/translation-draft';
import { v2NotFound } from '~/server/utils/v2';

function wantsSse(accept: string): boolean {
  return accept.split(',').some(item => {
    const [media, ...params] = item.split(';').map(part => part.trim());
    if (media?.toLowerCase() !== 'text/event-stream') return false;
    const quality = params.filter(value => /^q\s*=/i.test(value));
    if (!quality.length) return true;
    const match = /^q\s*=\s*(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/i.exec(quality[0] ?? '');
    return quality.length === 1 && !!match && Number(match[1]) > 0;
  });
}

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const streamed = wantsSse(getHeader(event, 'Accept') ?? '');
  const response = event.node.res;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    if (response.headersSent) return;
    setResponseHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8');
    setResponseHeader(event, 'X-Accel-Buffering', 'no');
  };
  const beginHeartbeat = () => {
    if (!streamed) return;
    heartbeat = setInterval(() => {
      if (response.destroyed || response.writableEnded || response.writableNeedDrain) return;
      start();
      response.write(': heartbeat\n\n');
    }, 5000);
    heartbeat.unref();
  };
  try {
    if (!postSummaryDraftEnabled()) v2NotFound();
    const result = await summarizePost(event, beginHeartbeat);
    if (!streamed || result.code !== 200) return result;
    if (!response.destroyed && !response.writableEnded) {
      start();
      response.end(`event: done\ndata: ${JSON.stringify(result)}\n\n`);
    }
  } catch (error) {
    if (response.destroyed || response.writableEnded) return;
    if (!response.headersSent) return sendB23Error(event, postSummaryDraftPath, error);
    response.end(`event: failed\ndata: ${JSON.stringify(b23Failure(error).data)}\n\n`);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
});
