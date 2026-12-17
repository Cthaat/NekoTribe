import { defineEventHandler } from 'h3';
import { b31CreateAccountExportJob } from '../../services/b31/oracle-store';
import { readAccountExportSnapshot } from '../../services/v2/account-resources';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const data = await readAccountExportSnapshot(event, auth.userId).catch(() => ({
    posts: [],
    bookmarks: []
  }));
  return v2Ok(await b31CreateAccountExportJob(event, auth.userId, body.format, data));
});
